// Workspace files by their workspace-relative path: the path check (by its
// string, then by its real path), the short-lived metadata cache the file
// routes read, and the entries of the workspace root. Normalizing a path is
// stateless; the rest reads the runtime's workspace root and its metadata
// cache, which the factory gets as deps and reads at call time.

import fs from 'node:fs';
import path from 'node:path';

import { isRealPathWithinRoot } from './workspace-symlink-guard.mjs';
import { workspaceContentType } from './workspace-file-types.mjs';

const WORKSPACE_META_CACHE_TTL_MS = 2_000;

export function normalizeWorkspaceRelativePath(rawPath) {
  const value = String(rawPath || '').trim();
  if (!value) return '';
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return '';
  }
  const withoutNulls = decoded.replace(/\0/g, '');
  const normalized = withoutNulls
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/')
    .trim();
  if (!normalized) return '';
  const parts = normalized.split('/').filter(Boolean);
  if (!parts.length) return '';
  if (parts.some((part) => part === '.' || part === '..')) return '';
  return parts.join(path.sep);
}

// deps: currentWorkspaceRootPath(), normalizeConversationWorkspaceRootPath(path)
// and workspaceFileMetaCache (the runtime's Map, also cleared by its watcher
// and its root switch and read by the file routes).
export function createWorkspaceFiles(deps) {
  // `{ absolutePath, root }` of a workspace-relative path, by its string alone
  // (no link resolved, nothing under the root read); null for one outside it.
  function workspaceFileTarget(rawPath, rootPath = null) {
    const normalized = normalizeWorkspaceRelativePath(rawPath);
    if (!normalized) return null;
    const activeWorkspaceRoot = deps.normalizeConversationWorkspaceRootPath(rootPath) || deps.currentWorkspaceRootPath();
    const absolutePath = path.resolve(activeWorkspaceRoot, normalized);
    const relativeToRoot = path.relative(activeWorkspaceRoot, absolutePath);
    if (!relativeToRoot || relativeToRoot === '.') return null;
    if (relativeToRoot.startsWith('..') || path.isAbsolute(relativeToRoot)) return null;
    return { absolutePath, root: activeWorkspaceRoot };
  }

  // The path GET /api/files/* is asked for, as a string: what a file
  // capability is checked against before any link is resolved.
  function resolveWorkspaceFileTargetPath(rawPath, rootPath = null) {
    return workspaceFileTarget(rawPath, rootPath)?.absolutePath || null;
  }

  function resolveWorkspaceFilePath(rawPath, rootPath = null) {
    const target = workspaceFileTarget(rawPath, rootPath);
    if (!target) return null;
    const { absolutePath, root: activeWorkspaceRoot } = target;
    // Lexical containment is not enough: a symlink inside the workspace resolves to
    // a real path outside it and the serve path follows it. Match the tree/list
    // walkers' symlink rejection by verifying the real path stays within the root.
    if (!isRealPathWithinRoot(absolutePath, activeWorkspaceRoot)) return null;
    return absolutePath;
  }

  function cacheWorkspaceFileMeta(filePath, value) {
    deps.workspaceFileMetaCache.set(filePath, { cachedAt: Date.now(), value });
    return value;
  }

  function readWorkspaceFileMeta(filePath) {
    const cached = deps.workspaceFileMetaCache.get(filePath);
    if (cached && (Date.now() - cached.cachedAt) <= WORKSPACE_META_CACHE_TTL_MS) {
      return cached.value;
    }

    let stat = null;
    try {
      stat = fs.statSync(filePath);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        return cacheWorkspaceFileMeta(filePath, { kind: 'missing' });
      }
      throw error;
    }

    if (!stat.isFile()) {
      return cacheWorkspaceFileMeta(filePath, { kind: 'not_file' });
    }

    return cacheWorkspaceFileMeta(filePath, {
      kind: 'file',
      size: Number(stat.size || 0),
      mtimeMs: Number(stat.mtimeMs || 0),
      contentType: workspaceContentType(filePath),
    });
  }

  function listWorkspaceRootEntries() {
    try {
      return fs.readdirSync(deps.currentWorkspaceRootPath()).filter((name) => {
        const value = String(name || '').trim();
        return value && value !== '.' && value !== '..';
      });
    } catch {
      return [];
    }
  }

  return {
    resolveWorkspaceFileTargetPath,
    resolveWorkspaceFilePath,
    readWorkspaceFileMeta,
    listWorkspaceRootEntries,
  };
}
