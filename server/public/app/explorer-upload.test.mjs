import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { tEn } from './i18n-test-helper.mjs';

import { listedNamesOf, runExplorerUploads, splitDroppedItems, uploadSummaryText } from './explorer-upload.mjs';

const file = (name) => ({ name });

// A relay stand-in: `present` maps a name to 'file' or 'dir'; each call is recorded.
function fakeRelay(present = {}) {
  const calls = [];
  const names = new Map(Object.entries(present));
  return {
    calls,
    upload: async (f, { overwrite }) => {
      calls.push({ name: f.name, overwrite });
      const kind = names.get(f.name);
      if (kind === 'dir') return { ok: false, status: 409, directory: true, error: 'A folder has that name' }; // i18n-ignore: the relay's answer
      if (kind === 'file' && !overwrite) return { ok: false, status: 409, exists: true, error: 'That name is already taken' };
      if (f.name === 'broken.txt') return { ok: false, status: 500, error: 'Disk full' };
      names.set(f.name, 'file');
      return { ok: true, status: 200 };
    },
  };
}

function answers(map) {
  const asked = [];
  return { asked, askReplace: async (name) => { asked.push(name); return map[name] === 'replace'; } };
}

test('new names upload without a question', async () => {
  const relay = fakeRelay();
  const ask = answers({});
  const summary = await runExplorerUploads({ files: [file('a.txt'), file('b.txt')], upload: relay.upload, askReplace: ask.askReplace });
  assert.deepEqual(summary, { uploaded: 2, skipped: 0, errors: [] });
  assert.deepEqual(ask.asked, []);
  assert.deepEqual(relay.calls, [{ name: 'a.txt', overwrite: false }, { name: 'b.txt', overwrite: false }]);
});

test('a listed file asks first: Replace sends with overwrite, Skip sends nothing and the others go on', async () => {
  const relay = fakeRelay({ 'keep.txt': 'file', 'swap.txt': 'file' });
  const ask = answers({ 'swap.txt': 'replace', 'keep.txt': 'skip' });
  const summary = await runExplorerUploads({
    files: [file('keep.txt'), file('swap.txt'), file('new.txt')],
    existing: new Map([['keep.txt', 'file'], ['swap.txt', 'file']]),
    upload: relay.upload,
    askReplace: ask.askReplace,
  });
  assert.deepEqual(ask.asked, ['keep.txt', 'swap.txt']);
  assert.deepEqual(relay.calls, [{ name: 'swap.txt', overwrite: true }, { name: 'new.txt', overwrite: false }]);
  assert.deepEqual(summary, { uploaded: 2, skipped: 1, errors: [] });
});

test('a file the listing did not show asks when the relay answers exists', async () => {
  const relay = fakeRelay({ 'late.txt': 'file', 'late-2.txt': 'file' });
  const ask = answers({ 'late.txt': 'replace', 'late-2.txt': 'skip' });
  const summary = await runExplorerUploads({ files: [file('late.txt'), file('late-2.txt')], upload: relay.upload, askReplace: ask.askReplace });
  assert.deepEqual(relay.calls, [
    { name: 'late.txt', overwrite: false },
    { name: 'late.txt', overwrite: true },
    { name: 'late-2.txt', overwrite: false },
  ]);
  assert.deepEqual(summary, { uploaded: 1, skipped: 1, errors: [] });
});

test('a folder of that name is never replaced and never asked about', async () => {
  const relay = fakeRelay({ src: 'dir', hidden: 'dir' });
  const ask = answers({ src: 'replace', hidden: 'replace' });
  const summary = await runExplorerUploads({
    files: [file('src'), file('hidden'), file('ok.txt')],
    existing: new Map([['src', 'dir']]),
    upload: relay.upload,
    askReplace: ask.askReplace,
  });
  assert.deepEqual(ask.asked, []);
  // The listed folder is not even sent; the unlisted one is refused by the relay.
  assert.deepEqual(relay.calls.map((call) => call.name), ['hidden', 'ok.txt']);
  const folderExists = tEn('explorer.upload.folderExists');
  assert.deepEqual(summary.errors, [{ name: 'src', error: folderExists }, { name: 'hidden', error: folderExists }]);
  assert.equal(summary.uploaded, 1);
});

test('errors and an unreachable relay are counted per file; the batch goes on', async () => {
  const relay = fakeRelay();
  const summary = await runExplorerUploads({
    files: [file('broken.txt'), file('gone.txt'), file('fine.txt')],
    upload: async (f, options) => {
      if (f.name === 'gone.txt') throw new Error('The relay could not be reached');
      return relay.upload(f, options);
    },
    askReplace: async () => true,
  });
  assert.deepEqual(summary, {
    uploaded: 1,
    skipped: 0,
    errors: [{ name: 'broken.txt', error: 'Disk full' }, { name: 'gone.txt', error: 'The relay could not be reached' }],
  });
});

test('the same name twice in one batch asks the second time', async () => {
  const relay = fakeRelay();
  const ask = answers({ 'twice.txt': 'skip' });
  const summary = await runExplorerUploads({ files: [file('twice.txt'), file('twice.txt')], upload: relay.upload, askReplace: ask.askReplace });
  assert.deepEqual(ask.asked, ['twice.txt']);
  assert.deepEqual(summary, { uploaded: 1, skipped: 1, errors: [] });
});

test('the result line', () => {
  const uploaded = (count) => tEn('explorer.upload.uploaded', { count });
  assert.equal(uploadSummaryText({ uploaded: 3 }), uploaded(3));
  assert.equal(uploadSummaryText({ uploaded: 1, skipped: 2 }), `${uploaded(1)}, ${tEn('explorer.upload.skipped', { count: 2 })}`);
  assert.equal(
    uploadSummaryText({ uploaded: 0, errors: [{ name: 'a', error: 'x' }, { name: 'b', error: 'y' }, { name: 'c', error: 'z' }, { name: 'd', error: 'w' }] }),
    `${uploaded(0)}, ${tEn('explorer.upload.failedCount', { count: 4, errors: 'a: x; b: y; c: z; …' })}`,
  );
});

test('the result line joins through the common separators, whose English is RC3\'s', () => {
  const list = (a, b) => tEn('common.sep.list', { a, b });
  const clauses = (a, b) => tEn('common.sep.clauses', { a, b });
  const label = (l, value) => tEn('common.sep.label', { label: l, value });
  assert.equal(list('a', 'b'), 'a, b');
  assert.equal(clauses('a', 'b'), 'a; b');
  assert.equal(label('a', 'b'), 'a: b');
  const errors = [{ name: 'n1', error: 'e1' }, { name: 'n2', error: 'e2' }];
  assert.equal(
    uploadSummaryText({ uploaded: 2, skipped: 1, errors }),
    list(list(tEn('explorer.upload.uploaded', { count: 2 }), tEn('explorer.upload.skipped', { count: 1 })),
      tEn('explorer.upload.failedCount', { count: 2, errors: clauses(label('n1', 'e1'), label('n2', 'e2')) })),
  );
});

test('a drop: folders are counted and left out, files kept; without items the file list is used', () => {
  const item = (name, isDirectory) => ({ kind: 'file', webkitGetAsEntry: () => ({ isDirectory }), getAsFile: () => ({ name }) });
  const dropped = splitDroppedItems({ items: [item('a.txt', false), item('folder', true), { kind: 'string' }, item('b.txt', false)] });
  assert.deepEqual(dropped, { files: [{ name: 'a.txt' }, { name: 'b.txt' }], folders: 1 });
  // A synthetic transfer has no entries: its items are files.
  assert.deepEqual(splitDroppedItems({ items: [{ kind: 'file', webkitGetAsEntry: () => null, getAsFile: () => ({ name: 'c' }) }] }), { files: [{ name: 'c' }], folders: 0 });
  assert.deepEqual(splitDroppedItems({ files: [{ name: 'd' }] }), { files: [{ name: 'd' }], folders: 0 });
  assert.deepEqual(splitDroppedItems(null), { files: [], folders: 0 });
});

test('the listed names of a folder node', () => {
  const names = listedNamesOf({ children: [{ name: 'src', type: 'dir' }, { name: 'a.txt', type: 'file' }, { name: '' }] });
  assert.deepEqual([...names], [['src', 'dir'], ['a.txt', 'file']]);
  assert.deepEqual([...listedNamesOf(null)], []);
});

test('"Upload here" opens the picker inside the click, before the folder opens', () => {
  // A browser drops a file picker opened after an await (Safari, a slow listing).
  const source = fs.readFileSync(fileURLToPath(new URL('./attachments-view.js', import.meta.url)), 'utf8');
  const line = source.split('\n').find((text) => text.includes("id: 'upload'"));
  assert.ok(line, 'the Upload here menu item');
  const onSelect = line.slice(line.indexOf('onSelect'));
  assert.ok(onSelect.includes('explorerUpload.startUpload(entryPath)'));
  assert.ok(onSelect.indexOf('explorerUpload.startUpload(entryPath)') < onSelect.indexOf('setRepoCurrentPath(entryPath)'));
  assert.doesNotMatch(onSelect, /\.then\(/);
  const view = fs.readFileSync(fileURLToPath(new URL('./explorer-upload-view.js', import.meta.url)), 'utf8');
  const start = view.slice(view.indexOf('function startUpload'), view.indexOf('document.getElementById(\'repo-upload-btn\')'));
  assert.doesNotMatch(start, /await|\.then\(/);
  assert.match(start, /dataset\.target = target;\s*input\.click\(\);/);
});
