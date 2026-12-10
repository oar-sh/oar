import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  BROWSER_SCREENSHOTS_DIR_NAME,
  BROWSER_SCREENSHOT_MAX_AGE_MS,
  createBrowserScreenshotStore,
  hasBrowserImage,
} from './browser-screenshots.mjs';
import { createBrowserLinkTool } from './browser-link-tool.mjs';
import { createProtectedRelayFiles } from './relay-protected-files.mjs';

const NOW = Date.parse('2026-12-08T14:05:03.123Z');
const DAY = 24 * 60 * 60 * 1000;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake-png-body')]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('fake-jpeg-body')]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBPVP8 fake')]);

function tempDataDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-browser-shots-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function store(dataDir, options = {}) {
  let counter = 0;
  return createBrowserScreenshotStore({ dataDir, now: () => NOW, randomId: () => `r${++counter}`, logger: { log() {}, warn() {} }, ...options });
}

function shot(bytes = PNG, mime = 'image/png') {
  return { image: { data: bytes.toString('base64'), mime, width: 1280, height: 800 }, url: 'https://shop.example.com/' };
}

/** A file in the store's folder, `ageMs` old, of `size` bytes. */
function seed(root, conversation, name, { ageMs = 0, size = 10, now = NOW } = {}) {
  const dir = path.join(root, conversation);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, Buffer.alloc(size));
  const at = new Date(now - ageMs);
  fs.utimesSync(file, at, at);
  return file;
}

test('an image becomes a file: its path and bytes, no temp file left, the answer shape without the data', async (t) => {
  const dataDir = tempDataDir(t);
  const screenshots = store(dataDir);
  const answer = await screenshots.store(shot(), { conversationId: 'conv-0123456789', op: 'screenshot' });
  const expected = path.join(dataDir, BROWSER_SCREENSHOTS_DIR_NAME, 'conv-012', '2026-12-08T14-05-03.123Z-screenshot-r1.png');
  assert.deepEqual(answer, { image: { path: expected, width: 1280, height: 800, mime: 'image/png', bytes: PNG.length }, url: 'https://shop.example.com/' });
  assert.deepEqual(fs.readFileSync(expected), PNG);
  assert.deepEqual(fs.readdirSync(path.dirname(expected)), [path.basename(expected)], 'no temp file is left');
  const protectedFiles = createProtectedRelayFiles({ dataDir, configPath: path.join(dataDir, 'config.json') });
  assert.equal(protectedFiles.isProtected(expected), false, 'the agent\'s markdown image may show it');
});

// host-platform: POSIX file modes (Windows has none to check).
test('the file is mode 0600 in a folder of mode 0700', { skip: process.platform === 'win32' }, async (t) => {
  const dataDir = tempDataDir(t);
  const answer = await store(dataDir).store(shot(), { conversationId: 'conv-0123456789', op: 'screenshot' });
  assert.equal(fs.statSync(answer.image.path).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(answer.image.path)).mode & 0o777, 0o700);
});

test('JPEG and WebP get their extension; a wrong type or wrong bytes are not stored and say why', async (t) => {
  const dataDir = tempDataDir(t);
  const screenshots = store(dataDir);
  assert.match((await screenshots.store(shot(JPEG, 'image/jpeg'), { conversationId: 'c1', op: 'screenshot' })).image.path, /-screenshot-r1\.jpg$/);
  assert.match((await screenshots.store(shot(WEBP, 'IMAGE/WEBP'), { conversationId: 'c1', op: 'screenshot' })).image.path, /-screenshot-r2\.webp$/);
  const gif = await screenshots.store(shot(PNG, 'image/gif'), { conversationId: 'c1', op: 'screenshot' });
  assert.deepEqual(gif.image, { mime: 'image/gif', width: 1280, height: 800, bytes: 0, error: 'The image is image/gif, not PNG, JPEG or WebP; it was not stored.' });
  const html = await screenshots.store(shot(Buffer.from('<svg onload=x>'), 'image/png'), { conversationId: 'c1', op: 'screenshot' });
  assert.equal(html.image.error, 'The image data is not a PNG image; it was not stored.');
  assert.equal(html.image.data, undefined);
  assert.equal(fs.readdirSync(path.join(screenshots.root, 'c1')).length, 2);
});

test('the conversation and op parts of the name are cleaned; a result without an image passes as it is', async (t) => {
  const dataDir = tempDataDir(t);
  const screenshots = store(dataDir);
  const answer = await screenshots.store(shot(), { conversationId: '../../etc', op: '../x' });
  assert.equal(path.dirname(answer.image.path), path.join(screenshots.root, 'etc'));
  assert.match(path.basename(answer.image.path), /-x-r1\.png$/);
  const plain = { html: '<main></main>' };
  assert.equal(await screenshots.store(plain, { conversationId: 'c1', op: 'dom' }), plain);
  assert.equal(hasBrowserImage({ image: { path: '/x.png' } }), false);
  assert.equal(hasBrowserImage(null), false);
});

test('without a data folder nothing is stored and the data is dropped', async () => {
  const answer = await createBrowserScreenshotStore({ dataDir: '' }).store(shot(), { conversationId: 'c1', op: 'screenshot' });
  assert.equal(answer.image.error, 'This relay has no data folder to store the image in.');
  assert.equal(answer.image.data, undefined);
});

test('pruning by age: files older than 14 days go, with their empty folders', async (t) => {
  const dataDir = tempDataDir(t);
  const screenshots = store(dataDir);
  const root = screenshots.root;
  const old = seed(root, 'conv-old', 'a.png', { ageMs: BROWSER_SCREENSHOT_MAX_AGE_MS + DAY });
  const fresh = seed(root, 'conv-new', 'b.png', { ageMs: BROWSER_SCREENSHOT_MAX_AGE_MS - DAY });
  assert.deepEqual(await screenshots.prune(), { removed: 1, kept: 1, bytes: 10 });
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(path.dirname(old)), false);
  assert.equal(fs.existsSync(fresh), true);
});

test('pruning by size: the oldest go first until all of them fit; a write prunes too', async (t) => {
  const dataDir = tempDataDir(t);
  // The file a write makes has the wall clock's time: the others are older.
  const wall = Date.now();
  const screenshots = store(dataDir, { maxTotalBytes: 100, now: () => wall });
  const root = screenshots.root;
  const oldest = seed(root, 'c1', 'oldest.png', { ageMs: 30_000, size: 40, now: wall });
  const middle = seed(root, 'c2', 'middle.png', { ageMs: 20_000, size: 40, now: wall });
  const newest = seed(root, 'c1', 'newest.png', { ageMs: 10_000, size: 40, now: wall });
  assert.deepEqual(await screenshots.prune(), { removed: 1, kept: 2, bytes: 80 });
  assert.equal(fs.existsSync(oldest), false);
  assert.equal(fs.existsSync(middle), true);
  const written = await screenshots.store(shot(), { conversationId: 'c3', op: 'screenshot' });
  assert.equal(fs.existsSync(written.image.path), true, 'the new file is the newest');
  assert.equal(fs.existsSync(middle), false);
  assert.equal(fs.existsSync(newest), true);
});

test('an image past the total on its own stays after its write, so its path works; the next prune takes it', async (t) => {
  const dataDir = tempDataDir(t);
  const wall = Date.now();
  const screenshots = store(dataDir, { maxTotalBytes: PNG.length - 1, now: () => wall });
  const older = seed(screenshots.root, 'c1', 'older.png', { ageMs: 10_000, size: 5, now: wall });
  const written = await screenshots.store(shot(), { conversationId: 'c2', op: 'screenshot' });
  assert.equal(written.image.bytes, PNG.length);
  assert.deepEqual(fs.readFileSync(written.image.path), PNG);
  assert.equal(fs.existsSync(older), false, 'the older ones still go');
  assert.deepEqual(await screenshots.prune(), { removed: 1, kept: 0, bytes: 0 });
  assert.equal(fs.existsSync(written.image.path), false);
});

test('the browser tool stores a result\'s image on the calling relay and prunes when it is made (boot)', async (t) => {
  const dataDir = tempDataDir(t);
  const stale = seed(path.join(dataDir, BROWSER_SCREENSHOTS_DIR_NAME), 'conv-old', 'a.png', { ageMs: 30 * DAY });
  const link = { id: 'bl_one', connected: true, tabs: [] };
  const tool = createBrowserLinkTool({
    browserLink: {
      list: () => [link],
      connected: () => [link],
      tabsOf: () => [],
      pickLink: () => ({ ok: true, linkId: 'bl_one' }),
      call: async () => ({ ok: true, result: shot() }),
    },
    browserLinkAgents: () => true,
    requestApproval: async () => ({ approved: true, scope: 'once' }),
    localTarget: async () => ({ id: 'self', name: 'relay-a', local: true }),
    logger: { log() {}, warn() {} },
    dataDir,
  });
  await tool.screenshotsPruned;
  assert.equal(fs.existsSync(stale), false);
  const answer = await tool.run({ conversationId: 'conv-abcdef123', args: { relay: 'this', op: 'screenshot', tab: 4, timeout_ms: 60_000 } });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.summary, 'browser screenshot, tab 4, image saved');
  const { image } = answer.body.result;
  assert.deepEqual(Object.keys(image).sort(), ['bytes', 'height', 'mime', 'path', 'width']);
  assert.equal(path.dirname(image.path), path.join(dataDir, BROWSER_SCREENSHOTS_DIR_NAME, 'conv-abc'));
  assert.ok(!JSON.stringify(answer.body).includes(PNG.toString('base64')), 'no image data in the answer');
});
