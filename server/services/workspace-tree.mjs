// The workspace tree: one directory's entries (the file tree's lazy load)
// and a whole-tree snapshot, with the entry filter and order they share.
// The filter, the order, the query flag and the web path are stateless; the
// listings read the runtime's workspace root and its path check, which the
// factory gets as deps and reads at call time.

import fs from 'node:fs';
import path from 'node:path';

import { workspaceRootDisplayName } from '../workspace-root.mjs';
import { normalizeWorkspaceRelativePath } from './workspace-files.mjs';
import { workspaceContentType, workspacePreviewKindForMeta } from './workspace-file-types.mjs';

const REPO_HEAVY_DIR_NAMES = new Set(['.git', 'node_modules']);
export const MAX_REPO_TREE_NODES = 20_000;
const MAX_REPO_TREE_DEPTH = 64;

export function parseBooleanQueryFlag(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on') return true;
  if (normalized === '0' || normalized === 'false' || normalized === 'no' || normalized === 'off') return false;
  return fallback;
}

export function shouldSkipRepoEntryName(entryName, { includeHidden = false, includeHeavy = false } = {}) {
  const name = String(entryName || '').trim();
  if (!name || name === '.' || name === '..') return true;
  const lower = name.toLowerCase();
  if (!includeHeavy && REPO_HEAVY_DIR_NAMES.has(lower)) return true;
  if (!includeHidden && name.startsWith('.')) return true;
  return false;
}

export function compareRepoDirEntries(a, b) {
  const typeA = a.isDirectory() ? 0 : 1;
  const typeB = b.isDirectory() ? 0 : 1;
  if (typeA !== typeB) return typeA - typeB;
  return String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' });
}

export function toRepoWebPath(value) {
  return String(value || '').replace(/\\/g, '/');
}

// deps: currentWorkspaceRootPath, normalizeConversationWorkspaceRootPath and
// resolveWorkspaceFilePath, all owned by the runtime and read at call time.
export function createWorkspaceTree(deps) {
  function fetchWorkspaceDirectoryEntries(requestedPath, {
    includeHidden = false,
    includeHeavy = false,
    rootPath = null,
  } = {}, cb) {
    const activeWorkspaceRoot = deps.normalizeConversationWorkspaceRootPath(rootPath) || deps.currentWorkspaceRootPath();
    if (!activeWorkspaceRoot) {
      const error = new Error('Workspace root unavailable');
      error.statusCode = 500;
      cb(error);
      return;
    }

    const rawPath = String(requestedPath || '').trim();
    const normalizedRelativePath = rawPath
      ? normalizeWorkspaceRelativePath(rawPath)
      : '';
    if (rawPath && !normalizedRelativePath) {
      const error = new Error('Invalid workspace path');
      error.statusCode = 400;
      cb(error);
      return;
    }

    const absolutePath = normalizedRelativePath
      ? deps.resolveWorkspaceFilePath(normalizedRelativePath, activeWorkspaceRoot)
      : activeWorkspaceRoot;
    if (!absolutePath) {
      const error = new Error('Invalid workspace path');
      error.statusCode = 400;
      cb(error);
      return;
    }

    let stat = null;
    try {
      stat = fs.statSync(absolutePath);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        const notFound = new Error('Path not found');
        notFound.statusCode = 404;
        cb(notFound);
        return;
      }
      const failed = new Error(error?.message || 'Failed to read path metadata');
      failed.statusCode = 500;
      cb(failed);
      return;
    }
    if (!stat.isDirectory()) {
      const error = new Error('Path must reference a directory');
      error.statusCode = 400;
      cb(error);
      return;
    }

    let entries = [];
    try {
      entries = fs.readdirSync(absolutePath, { withFileTypes: true });
    } catch (error) {
      const failed = new Error(error?.message || 'Failed to list directory');
      failed.statusCode = 500;
      cb(failed);
      return;
    }

    const children = [];
    const visibleEntries = entries
      .filter((entry) => !shouldSkipRepoEntryName(entry?.name, { includeHidden, includeHeavy }))
      .sort(compareRepoDirEntries);
    for (const entry of visibleEntries) {
      const childName = String(entry?.name || '').trim();
      if (!childName) continue;
      const childAbsolutePath = path.join(absolutePath, childName);

      let childStat = null;
      try {
        childStat = fs.lstatSync(childAbsolutePath);
      } catch {
        continue;
      }
      if (!childStat || childStat.isSymbolicLink()) continue;

      const childRelativePath = normalizedRelativePath
        ? path.join(normalizedRelativePath, childName)
        : childName;
      const childWebPath = toRepoWebPath(childRelativePath);
      const childType = childStat.isDirectory() ? 'dir' : 'file';
      const childNode = {
        path: childWebPath,
        name: childName,
        type: childType,
        mtime: childStat.mtime ? childStat.mtime.toISOString() : null,
      };
      if (childType === 'dir') {
        childNode.children = [];
        childNode.lazy = true;
        childNode.childrenLoaded = false;
        children.push(childNode);
        continue;
      }

      const ext = path.extname(childAbsolutePath).toLowerCase();
      const contentType = workspaceContentType(childAbsolutePath);
      childNode.ext = ext || null;
      childNode.size = Number(childStat.size || 0);
      childNode.contentType = contentType;
      childNode.previewKind = workspacePreviewKindForMeta(childAbsolutePath, contentType);
      children.push(childNode);
    }

    const nodePath = toRepoWebPath(normalizedRelativePath);
    const nodeName = normalizedRelativePath
      ? (path.basename(absolutePath) || nodePath)
      : workspaceRootDisplayName(activeWorkspaceRoot);
    cb(null, {
      node: {
        path: nodePath,
        name: nodeName,
        type: 'dir',
        children,
        childrenLoaded: true,
        lazy: false,
      },
      rootPath: activeWorkspaceRoot,
      rootName: workspaceRootDisplayName(activeWorkspaceRoot),
      includeHidden,
      includeHeavy,
    });
  }

  function buildRepositoryTreeSnapshot({
    includeHidden = false,
    includeHeavy = false,
    maxNodes = MAX_REPO_TREE_NODES,
    rootPath = null,
    rootName = null,
  } = {}) {
    const activeWorkspaceRoot = deps.normalizeConversationWorkspaceRootPath(rootPath) || deps.currentWorkspaceRootPath();
    const activeWorkspaceRootName = String(rootName || '').trim() || workspaceRootDisplayName(activeWorkspaceRoot);
    const safeMaxNodes = Number.isFinite(Number(maxNodes))
      ? Math.max(500, Math.min(Number(maxNodes), MAX_REPO_TREE_NODES))
      : MAX_REPO_TREE_NODES;

    let nodeCount = 0;
    let truncated = false;

    function walk(absolutePath, relativePath, depth = 0) {
      if (truncated || nodeCount >= safeMaxNodes) {
        truncated = true;
        return null;
      }

      let stat = null;
      try {
        stat = fs.lstatSync(absolutePath);
      } catch {
        return null;
      }
      if (!stat) return null;
      if (stat.isSymbolicLink()) return null;

      const node = {
        path: toRepoWebPath(relativePath),
        name: relativePath ? path.basename(absolutePath) : activeWorkspaceRootName,
        type: stat.isDirectory() ? 'dir' : 'file',
        mtime: stat.mtime ? stat.mtime.toISOString() : null,
      };
      nodeCount += 1;

      if (node.type === 'file') {
        const ext = path.extname(absolutePath).toLowerCase();
        const contentType = workspaceContentType(absolutePath);
        node.ext = ext || null;
        node.size = Number(stat.size || 0);
        node.contentType = contentType;
        node.previewKind = workspacePreviewKindForMeta(absolutePath, contentType);
        return node;
      }

      if (depth >= MAX_REPO_TREE_DEPTH) {
        node.children = [];
        node.depthLimited = true;
        return node;
      }

      let entries = [];
      try {
        entries = fs.readdirSync(absolutePath, { withFileTypes: true });
      } catch {
        node.children = [];
        node.readError = true;
        return node;
      }

      const visibleEntries = entries
        .filter((entry) => !shouldSkipRepoEntryName(entry?.name, { includeHidden, includeHeavy }))
        .sort(compareRepoDirEntries);

      node.children = [];
      for (const entry of visibleEntries) {
        if (nodeCount >= safeMaxNodes) {
          truncated = true;
          break;
        }
        const childName = String(entry?.name || '').trim();
        if (!childName) continue;
        const childAbsolutePath = path.join(absolutePath, childName);
        const childRelativePath = relativePath ? path.join(relativePath, childName) : childName;
        const childNode = walk(childAbsolutePath, childRelativePath, depth + 1);
        if (childNode) node.children.push(childNode);
      }

      return node;
    }

    const root = walk(activeWorkspaceRoot, '', 0) || {
      path: '',
      name: activeWorkspaceRootName,
      type: 'dir',
      children: [],
    };

    return {
      root,
      nodeCount,
      truncated,
      maxNodes: safeMaxNodes,
      includeHidden,
      includeHeavy,
      rootName: activeWorkspaceRootName,
      rootPath: activeWorkspaceRoot,
    };
  }

  return {
    fetchWorkspaceDirectoryEntries,
    buildRepositoryTreeSnapshot,
  };
}
