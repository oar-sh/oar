import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createWorkspaceFileWatcher } from './workspace-file-watcher.mjs';

// Counts the fs.watch watchers the factory keeps open per root: one per root
// at boot, one on the new root (and none on the old) after a root switch, and
// none after shutdown. The start guard is what keeps a doubled start from
// opening a second watcher on one root; dropping it opens two and leaves one
// of them unclosed after shutdown.
test('one fs.watch per root at boot and after a root switch, none after shutdown', (t) => {
  const open = new Map(); // root -> how many watchers are open on it
  const watch = t.mock.method(fs, 'watch', (root) => {
    let closed = false;
    open.set(root, (open.get(root) || 0) + 1);
    return {
      close() {
        if (closed) return;
        closed = true;
        open.set(root, (open.get(root) || 0) - 1);
      },
      on() {},
    };
  });

  const cache = { clear() {}, delete() {} };
  let root = '/ws/one';
  const watcher = createWorkspaceFileWatcher({
    currentWorkspaceRootPath: () => root,
    workspaceFileMetaCache: cache,
  });

  try {
    // Boot: one watcher on the root.
    watcher.startWorkspaceFileWatcher();
    assert.equal(open.get('/ws/one'), 1);

    // A doubled start still keeps one watcher on the root (the guard).
    watcher.startWorkspaceFileWatcher();
    assert.equal(open.get('/ws/one'), 1, 'the start guard keeps one watcher per root');

    // A root switch closes the old root's watcher and opens one on the new root.
    root = '/ws/two';
    watcher.stopWorkspaceFileWatcher();
    watcher.startWorkspaceFileWatcher();
    assert.equal(open.get('/ws/one'), 0, 'the old root watcher is closed');
    assert.equal(open.get('/ws/two'), 1);

    // Shutdown closes the last watcher.
    watcher.stopWorkspaceFileWatcher();
    assert.equal(open.get('/ws/two'), 0);
  } finally {
    watch.mock.restore();
  }
});
