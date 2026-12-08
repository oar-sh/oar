// The workspace file watcher: one fs.watch on the workspace root that drops
// changed paths from the file metadata cache (the whole cache when the
// event names no path or the watcher fails). The watcher handle lives in
// the factory; the root and the cache are the runtime's, read at call time.

import fs from 'node:fs';
import path from 'node:path';

const WORKSPACE_RECURSIVE_WATCH_SUPPORTED = process.platform === 'win32' || process.platform === 'darwin';

// deps: currentWorkspaceRootPath and workspaceFileMetaCache, both owned by the
// runtime and read at call time.
export function createWorkspaceFileWatcher(deps) {
  let workspaceFileWatcher = null;

  function stopWorkspaceFileWatcher() {
    if (!workspaceFileWatcher) return;
    try {
      workspaceFileWatcher.close();
    } catch {}
    workspaceFileWatcher = null;
  }

  function startWorkspaceFileWatcher() {
    if (workspaceFileWatcher) return;
    const rootForWatch = deps.currentWorkspaceRootPath();
    const watchOptions = WORKSPACE_RECURSIVE_WATCH_SUPPORTED ? { recursive: true } : {};
    try {
      workspaceFileWatcher = fs.watch(rootForWatch, watchOptions, (eventType, changedPath) => {
        if (!changedPath) {
          deps.workspaceFileMetaCache.clear();
          return;
        }
        const absoluteChangedPath = path.resolve(rootForWatch, String(changedPath));
        deps.workspaceFileMetaCache.delete(absoluteChangedPath);
        if (eventType === 'rename') {
          deps.workspaceFileMetaCache.delete(path.normalize(absoluteChangedPath));
        }
      });
      workspaceFileWatcher.on('error', (error) => {
        console.warn(`[server] Workspace watcher error: ${error?.message || String(error)}; clearing file cache`);
        deps.workspaceFileMetaCache.clear();
      });
      console.log(`[server] Workspace file watcher enabled at: ${rootForWatch}`);
    } catch (error) {
      console.warn(`[server] Workspace file watcher unavailable: ${error?.message || String(error)}`);
    }
  }

  return {
    startWorkspaceFileWatcher,
    stopWorkspaceFileWatcher,
  };
}
