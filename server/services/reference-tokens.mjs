// `@file:` and `@folder:` reference tokens in a message's text: found, then
// resolved against the workspace root or a drive path, and an image they name
// attached to the message. Finding the tokens is stateless; resolving them
// reads the workspace and drive helpers of the runtime, which the factory
// gets as deps and reads at call time.

import path from 'node:path';
import fs from 'node:fs';

import { MAX_REFERENCE_IMAGE_ATTACHMENT_BYTES } from './message-attachments.mjs';

const REFERENCE_TOKEN_PATTERN_BACKTICK = /`@(file|folder):([^`]+)`/gi;
const REFERENCE_TOKEN_PATTERN_PLAIN = /(^|[\s(])@(file|folder):([^\s`]+)/gi;

export function normalizeReferenceTokenPath(rawPath, { trimTrailingPunctuation = false } = {}) {
  if (rawPath === null || rawPath === undefined) return '';
  let value = String(rawPath || '').replace(/\0/g, '').trim();
  if (!value) return '';
  if (trimTrailingPunctuation) {
    value = value.replace(/[),.;!?]+$/g, '').trim();
  }
  if (!value) return '';
  return value.replace(/\\/g, '/').replace(/\/+/g, '/').trim();
}

export function extractReferenceTokensFromText(text) {
  const source = String(text || '');
  if (!source) return [];
  const tokens = [];
  const seen = new Set();

  let match = null;
  REFERENCE_TOKEN_PATTERN_BACKTICK.lastIndex = 0;
  while ((match = REFERENCE_TOKEN_PATTERN_BACKTICK.exec(source)) !== null) {
    const kind = String(match[1] || '').trim().toLowerCase();
    const tokenPath = normalizeReferenceTokenPath(match[2], { trimTrailingPunctuation: false });
    if (!tokenPath) continue;
    const key = `${kind}:${tokenPath.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push({ kind, path: tokenPath, wrapped: true });
  }

  REFERENCE_TOKEN_PATTERN_PLAIN.lastIndex = 0;
  while ((match = REFERENCE_TOKEN_PATTERN_PLAIN.exec(source)) !== null) {
    const kind = String(match[2] || '').trim().toLowerCase();
    const tokenPath = normalizeReferenceTokenPath(match[3], { trimTrailingPunctuation: true });
    if (!tokenPath) continue;
    const key = `${kind}:${tokenPath.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push({ kind, path: tokenPath, wrapped: false });
  }

  return tokens.filter((token) => token.kind === 'file' || token.kind === 'folder');
}

/**
 * Called once at start. deps: normalizeDriveAbsolutePath,
 * driveRootFromAbsolutePath, toDriveWebPath, resolveWorkspaceFilePath,
 * readWorkspaceFileMeta, toRepoWebPath, currentWorkspaceRootPath,
 * workspaceContentType (functions) and remotePath (the relay's path prefix).
 * Every one is read when a token is resolved, not here.
 */
export function createReferenceTokenResolver(deps) {
  function resolveReferenceFolderToken(tokenPath) {
    const normalized = normalizeReferenceTokenPath(tokenPath);
    if (!normalized) return null;
    const looksDrivePath = /^[A-Za-z]:(?:\/|$)/.test(normalized);
    if (looksDrivePath) {
      const absolutePath = deps.normalizeDriveAbsolutePath(normalized);
      if (!absolutePath) return null;
      try {
        const stat = fs.statSync(absolutePath);
        if (!stat.isDirectory()) return null;
      } catch {
        return null;
      }
      return {
        source: 'drives',
        absolutePath,
        webPath: deps.toDriveWebPath(absolutePath),
      };
    }

    const absolutePath = deps.resolveWorkspaceFilePath(normalized);
    if (!absolutePath) return null;
    try {
      const stat = fs.statSync(absolutePath);
      if (!stat.isDirectory()) return null;
    } catch {
      return null;
    }
    return {
      source: 'workspace',
      absolutePath,
      webPath: deps.toRepoWebPath(path.relative(deps.currentWorkspaceRootPath(), absolutePath)),
    };
  }

  function resolveReferenceFileToken(tokenPath) {
    const normalized = normalizeReferenceTokenPath(tokenPath);
    if (!normalized) return null;
    const looksDrivePath = /^[A-Za-z]:(?:\/|$)/.test(normalized);
    if (looksDrivePath) {
      const absolutePath = deps.normalizeDriveAbsolutePath(normalized);
      if (!absolutePath) return null;
      const rootAbsolute = deps.driveRootFromAbsolutePath(absolutePath);
      if (!rootAbsolute) return null;
      let meta = null;
      try {
        meta = deps.readWorkspaceFileMeta(absolutePath);
      } catch {
        return null;
      }
      if (!meta || meta.kind !== 'file') return null;
      return {
        source: 'drives',
        absolutePath,
        webPath: deps.toDriveWebPath(absolutePath),
        meta,
      };
    }

    const absolutePath = deps.resolveWorkspaceFilePath(normalized);
    if (!absolutePath) return null;
    let meta = null;
    try {
      meta = deps.readWorkspaceFileMeta(absolutePath);
    } catch {
      return null;
    }
    if (!meta || meta.kind !== 'file') return null;
    return {
      source: 'workspace',
      absolutePath,
      webPath: deps.toRepoWebPath(path.relative(deps.currentWorkspaceRootPath(), absolutePath)),
      meta,
    };
  }

  function buildReferenceAttachmentFromResolvedFile(resolvedFile) {
    if (!resolvedFile || typeof resolvedFile !== 'object') return null;
    const filePath = String(resolvedFile.absolutePath || '').trim();
    if (!filePath) return null;
    const contentType = String(resolvedFile?.meta?.contentType || deps.workspaceContentType(filePath) || '').toLowerCase();
    if (!contentType.startsWith('image/')) return null;

    const size = Number(resolvedFile?.meta?.size || 0);
    if (!Number.isFinite(size) || size <= 0 || size > MAX_REFERENCE_IMAGE_ATTACHMENT_BYTES) {
      return null;
    }

    const webPath = String(resolvedFile.webPath || '').trim();
    if (!webPath) return null;
    const source = resolvedFile.source === 'drives' ? 'drives' : 'workspace';
    const rawUrl = source === 'drives'
      ? `${deps.remotePath}/api/drives/file?path=${encodeURIComponent(webPath)}`
      : `${deps.remotePath}/api/files/${webPath.split('/').map((part) => encodeURIComponent(part)).join('/')}`;
    return {
      name: path.basename(filePath),
      type: contentType,
      size,
      path: filePath,
      source: 'reference',
      referenceToken: `@file:${webPath}`,
      contentUrl: rawUrl,
    };
  }

  function collectReferenceAttachmentsFromText(text) {
    const tokens = extractReferenceTokensFromText(text);
    const attachments = [];
    const skipped = [];
    const seenPaths = new Set();

    for (const token of tokens) {
      if (token.kind === 'folder') continue;
      const resolved = resolveReferenceFileToken(token.path);
      if (!resolved) continue;
      const imageAttachment = buildReferenceAttachmentFromResolvedFile(resolved);
      if (!imageAttachment) {
        const maybeSize = Number(resolved?.meta?.size || 0);
        const maybeType = String(resolved?.meta?.contentType || '').toLowerCase();
        if (maybeType.startsWith('image/') && maybeSize > MAX_REFERENCE_IMAGE_ATTACHMENT_BYTES) {
          skipped.push({
            token: `@file:${resolved.webPath}`,
            reason: `image exceeds ${MAX_REFERENCE_IMAGE_ATTACHMENT_BYTES} bytes`,
          });
        }
        continue;
      }
      const key = String(imageAttachment.path || '').toLowerCase();
      if (!key || seenPaths.has(key)) continue;
      seenPaths.add(key);
      attachments.push(imageAttachment);
    }

    return { attachments, skipped };
  }

  return {
    resolveReferenceFolderToken,
    resolveReferenceFileToken,
    buildReferenceAttachmentFromResolvedFile,
    collectReferenceAttachmentsFromText,
  };
}
