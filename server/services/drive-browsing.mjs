// Browsing outside the workspace: the drive letters of a Windows host and
// the folders on them (fsutil and PowerShell), or the folders of a Linux
// host from its root, each entry mapped to a node of the file explorer's
// tree. Stateless.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { windowsSystemToolPath } from '../../shared/windows-system-tools.mjs';
import {
  normalizeDriveAbsolutePath,
  normalizeLinuxAbsolutePath,
  toDriveWebPath,
} from './drives-path-helpers.mjs';
import { restoreSqliteTempEnv } from './database-file.mjs';
import { workspaceContentType, workspacePreviewKindForMeta } from './workspace-file-types.mjs';

const DRIVE_ROOT_PATTERN = /\b([A-Z]):\\/g;

export function driveDisplayName(drive) {
  const id = String(drive?.drive || '').trim();
  const label = String(drive?.label || '').trim();
  if (!id) return 'Drive';
  return label ? `${id} (${label})` : id;
}

export function mapDriveDirectoryEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const absolutePath = normalizeDriveAbsolutePath(entry.fullPath);
  if (!absolutePath) return null;
  const webPath = toDriveWebPath(absolutePath);
  if (!webPath) return null;
  const type = String(entry.type || '').toLowerCase() === 'dir' ? 'dir' : 'file';
  const node = {
    path: webPath,
    name: String(entry.name || path.win32.basename(absolutePath) || webPath),
    type,
    mtime: entry.mtime ? String(entry.mtime) : null,
  };
  if (type === 'dir') {
    node.children = [];
    node.lazy = true;
    node.childrenLoaded = false;
    return node;
  }
  const ext = path.extname(absolutePath).toLowerCase();
  const contentType = workspaceContentType(absolutePath);
  node.ext = ext || null;
  node.size = Number(entry.size || 0);
  node.contentType = contentType;
  node.previewKind = workspacePreviewKindForMeta(absolutePath, contentType);
  return node;
}

export function fetchBrowsableDrives(cb) {
  execFile('fsutil.exe', ['fsinfo', 'drives'], { windowsHide: true }, (err, stdout, stderr) => {
    if (err) return cb(new Error(`drive enumeration failed: ${stderr || err.message}`));

    const text = String(stdout || '').trim().toUpperCase();
    if (!text) return cb(null, []);

    const drives = [];
    const seen = new Set();
    DRIVE_ROOT_PATTERN.lastIndex = 0;
    let match = null;
    while ((match = DRIVE_ROOT_PATTERN.exec(text)) !== null) {
      const driveId = String(match[1] || '').trim().toUpperCase();
      if (!/^[A-Z]$/.test(driveId) || seen.has(driveId)) continue;
      seen.add(driveId);
      const rootAbsolute = `${driveId}:\\`;
      drives.push({
        drive: `${driveId}:`,
        rootAbsolute,
        webPath: toDriveWebPath(rootAbsolute),
        label: '',
        driveType: null,
        sizeBytes: 0,
        freeBytes: 0,
      });
    }
    cb(null, drives);
  });
}

export function fetchDriveDirectoryEntries(absoluteDirPath, { includeHidden = false } = {}, cb) {
  const normalizedDirPath = normalizeDriveAbsolutePath(absoluteDirPath);
  if (!normalizedDirPath) return cb(new Error('Invalid drive path'));
  const escapedPath = normalizedDirPath.replace(/'/g, "''");
  const forceFlag = includeHidden ? '-Force' : '';
  const psScript = [
    `$target = '${escapedPath}';`,
    `$rows = @(Get-ChildItem -LiteralPath $target ${forceFlag} -ErrorAction Stop`,
    '| Sort-Object @{Expression = { if ($_.PSIsContainer) { 0 } else { 1 } }}, Name',
    '| ForEach-Object {',
    '  $isDir = [bool]$_.PSIsContainer;',
    '  [pscustomobject]@{',
    '    name = [string]$_.Name;',
    '    fullPath = [string]$_.FullName;',
    '    type = if ($isDir) { "dir" } else { "file" };',
    '    ext = if ($isDir) { "" } else { [string]$_.Extension };',
    '    size = if ($isDir) { $null } else { [int64]$_.Length };',
    '    mtime = if ($_.LastWriteTimeUtc) { $_.LastWriteTimeUtc.ToString("o") } else { $null };',
    '  }',
    '});',
    '$rows | ConvertTo-Json -Depth 4 -Compress',
  ].join(' ');

  execFile(windowsSystemToolPath('powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', psScript], { env: restoreSqliteTempEnv({ ...process.env }), windowsHide: true }, (err, stdout, stderr) => {
    if (err) return cb(new Error(`drive list failed: ${stderr || err.message}`));
    const text = String(stdout || '').trim();
    if (!text) return cb(null, []);
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
      cb(null, list);
    } catch (parseErr) {
      cb(new Error(`drive list parse failed: ${parseErr.message}`));
    }
  });
}

export function fetchLinuxDirectoryEntries(absoluteDirPath, { includeHidden = false } = {}, cb) {
  const normalized = normalizeLinuxAbsolutePath(absoluteDirPath);
  if (!normalized) return cb(new Error('Invalid Linux path'));
  fs.readdir(normalized, { withFileTypes: true }, (err, dirents) => {
    if (err) return cb(new Error(`Linux dir list failed: ${err.message}`));
    const entries = [];
    let pending = dirents.length;
    if (pending === 0) return cb(null, []);
    for (const dirent of dirents) {
      const name = dirent.name;
      if (!includeHidden && name.startsWith('.')) {
        pending -= 1;
        if (pending === 0) cb(null, entries.filter(Boolean).sort((a, b) => {
          if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
          return a.name.localeCompare(b.name);
        }));
        continue;
      }
      const fullPath = path.posix.join(normalized, name);
      fs.stat(fullPath, (statErr, stat) => {
        if (!statErr && stat) {
          entries.push({
            name,
            fullPath,
            type: stat.isDirectory() ? 'dir' : 'file',
            ext: stat.isDirectory() ? '' : path.extname(name).toLowerCase(),
            size: stat.isDirectory() ? null : stat.size,
            mtime: stat.mtime ? stat.mtime.toISOString() : null,
          });
        }
        pending -= 1;
        if (pending === 0) {
          cb(null, entries.filter(Boolean).sort((a, b) => {
            if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
            return a.name.localeCompare(b.name);
          }));
        }
      });
    }
  });
}

export function mapLinuxDirectoryEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const absolutePath = normalizeLinuxAbsolutePath(entry.fullPath);
  if (!absolutePath) return null;
  const type = String(entry.type || '').toLowerCase() === 'dir' ? 'dir' : 'file';
  const node = {
    path: absolutePath,
    name: String(entry.name || path.posix.basename(absolutePath) || absolutePath),
    type,
    mtime: entry.mtime ? String(entry.mtime) : null,
  };
  if (type === 'dir') {
    node.children = [];
    node.lazy = true;
    node.childrenLoaded = false;
    return node;
  }
  const ext = path.extname(absolutePath).toLowerCase();
  const contentType = workspaceContentType(absolutePath);
  node.ext = ext || null;
  node.size = Number(entry.size || 0);
  node.contentType = contentType;
  node.previewKind = workspacePreviewKindForMeta(absolutePath, contentType);
  return node;
}
