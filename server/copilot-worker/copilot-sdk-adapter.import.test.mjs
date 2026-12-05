import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCopilotPermissionHandler } from './copilot-sdk-adapter.mjs';
import { IMPORT_SESSION_REASON } from '../../shared/import-session-guard.mjs';

const shell = { kind: 'shell', fullCommandText: 'git log -1', commands: [{ identifier: 'git', readOnly: true }] };
const write = { kind: 'write', fileName: '/home/dev/demo/a.txt' };
const read = { kind: 'read', intention: 'look', path: '/home/dev/demo/a.txt' };
// Every path exists and is its own real path.
const DEMO = { importRoot: '/home/dev/demo', realpath: (target) => target };

test('an import session approves reads only, before the mode logic', async () => {
  let importing = true;
  const handler = createCopilotPermissionHandler({ getRelayMode: () => 'agent', getReadOnlyImport: () => importing, ...DEMO });
  assert.deepEqual(await handler(shell), { kind: 'reject', feedback: IMPORT_SESSION_REASON });
  assert.deepEqual(await handler(write), { kind: 'reject', feedback: IMPORT_SESSION_REASON });
  assert.deepEqual(await handler({ kind: 'url', url: 'https://example.com' }), { kind: 'reject', feedback: IMPORT_SESSION_REASON });
  assert.deepEqual(await handler(read), { kind: 'approve-once' });

  importing = false;
  assert.deepEqual(await handler(shell), { kind: 'approve-once' });
  assert.deepEqual(await handler(write), { kind: 'approve-once' });
});

test('without the getter the handler keeps the mode logic', async () => {
  const handler = createCopilotPermissionHandler({ getRelayMode: () => 'agent' });
  assert.deepEqual(await handler(shell), { kind: 'approve-once' });
});

test('an import session approves reads inside its working directory only', async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'import-copilot-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'orchard');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'x');
  fs.mkdirSync(path.join(base, 'outside'));
  fs.writeFileSync(path.join(base, 'outside', 'secret.txt'), 'x');
  // A junction on Windows: no privilege needed.
  fs.symlinkSync(path.join(base, 'outside'), path.join(root, 'out'), process.platform === 'win32' ? 'junction' : 'dir'); // host-platform: a real folder link on this host's filesystem
  const handler = createCopilotPermissionHandler({ getReadOnlyImport: () => true, importRoot: root });
  const reject = { kind: 'reject', feedback: IMPORT_SESSION_REASON };
  const ask = (fields) => handler({ kind: 'read', intention: 'look', ...fields });
  assert.deepEqual(await ask({ path: path.join(root, 'src', 'a.js') }), { kind: 'approve-once' });
  assert.deepEqual(await ask({ path: path.join(root, 'src') }), { kind: 'approve-once' });
  assert.deepEqual(await ask({ path: path.join(base, 'outside', 'secret.txt') }), reject);
  assert.deepEqual(await ask({ path: `${root}/../outside/secret.txt` }), reject);
  assert.deepEqual(await ask({ path: path.join(root, 'out', 'secret.txt') }), reject);
  assert.deepEqual(await ask({ path: path.join(root, 'src', 'a.js'), resolvedPath: path.join(base, 'outside', 'secret.txt') }), reject);
  assert.deepEqual(await ask({}), reject, 'a read with no path');
  const rootless = createCopilotPermissionHandler({ getReadOnlyImport: () => true });
  assert.deepEqual(await rootless({ kind: 'read', path: path.join(root, 'src', 'a.js') }), reject);
});
