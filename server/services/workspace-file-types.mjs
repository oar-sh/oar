// What a workspace file is, by its name and its first bytes: the content
// type it is served with, the preview kind and highlight language the file
// viewer uses, and the bounded read a preview shows. Stateless.

import fs from 'node:fs';
import path from 'node:path';

export const MAX_WORKSPACE_PREVIEW_BYTES = 512 * 1024;
const WORKSPACE_PREVIEW_BINARY_SAMPLE_BYTES = 8 * 1024;
const WORKSPACE_CONTENT_TYPES = Object.freeze({
  '.md': 'text/markdown; charset=utf-8',
  '.mdx': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.rst': 'text/plain; charset=utf-8',
  '.adoc': 'text/plain; charset=utf-8',
  '.asciidoc': 'text/plain; charset=utf-8',
  '.tex': 'text/plain; charset=utf-8',
  '.bib': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonl': 'text/plain; charset=utf-8',
  '.ndjson': 'text/plain; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.jsx': 'text/plain; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.scss': 'text/plain; charset=utf-8',
  '.sass': 'text/plain; charset=utf-8',
  '.less': 'text/plain; charset=utf-8',
  '.vue': 'text/plain; charset=utf-8',
  '.svelte': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8',
  '.ini': 'text/plain; charset=utf-8',
  '.conf': 'text/plain; charset=utf-8',
  '.cfg': 'text/plain; charset=utf-8',
  '.properties': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
  '.graphql': 'text/plain; charset=utf-8',
  '.gql': 'text/plain; charset=utf-8',
  '.proto': 'text/plain; charset=utf-8',
  '.thrift': 'text/plain; charset=utf-8',
  '.sol': 'text/plain; charset=utf-8',
  '.ps1': 'text/plain; charset=utf-8',
  '.psm1': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
  '.bash': 'text/plain; charset=utf-8',
  '.zsh': 'text/plain; charset=utf-8',
  '.fish': 'text/plain; charset=utf-8',
  '.bat': 'text/plain; charset=utf-8',
  '.cmd': 'text/plain; charset=utf-8',
  '.go': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.java': 'text/plain; charset=utf-8',
  '.rb': 'text/plain; charset=utf-8',
  '.php': 'text/plain; charset=utf-8',
  '.c': 'text/plain; charset=utf-8',
  '.h': 'text/plain; charset=utf-8',
  '.cpp': 'text/plain; charset=utf-8',
  '.hpp': 'text/plain; charset=utf-8',
  '.cc': 'text/plain; charset=utf-8',
  '.cxx': 'text/plain; charset=utf-8',
  '.hh': 'text/plain; charset=utf-8',
  '.hxx': 'text/plain; charset=utf-8',
  '.cs': 'text/plain; charset=utf-8',
  '.kt': 'text/plain; charset=utf-8',
  '.kts': 'text/plain; charset=utf-8',
  '.swift': 'text/plain; charset=utf-8',
  '.m': 'text/plain; charset=utf-8',
  '.mm': 'text/plain; charset=utf-8',
  '.scala': 'text/plain; charset=utf-8',
  '.groovy': 'text/plain; charset=utf-8',
  '.dart': 'text/plain; charset=utf-8',
  '.zig': 'text/plain; charset=utf-8',
  '.ex': 'text/plain; charset=utf-8',
  '.exs': 'text/plain; charset=utf-8',
  '.erl': 'text/plain; charset=utf-8',
  '.hrl': 'text/plain; charset=utf-8',
  '.fs': 'text/plain; charset=utf-8',
  '.fsx': 'text/plain; charset=utf-8',
  '.vb': 'text/plain; charset=utf-8',
  '.pl': 'text/plain; charset=utf-8',
  '.pm': 'text/plain; charset=utf-8',
  '.lua': 'text/plain; charset=utf-8',
  '.r': 'text/plain; charset=utf-8',
  '.clj': 'text/plain; charset=utf-8',
  '.cljs': 'text/plain; charset=utf-8',
  '.hs': 'text/plain; charset=utf-8',
  '.ml': 'text/plain; charset=utf-8',
  '.mli': 'text/plain; charset=utf-8',
  '.rs': 'text/plain; charset=utf-8',
  '.lock': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
  '.weba': 'audio/webm',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.ogv': 'video/ogg',
  '.wmv': 'video/x-ms-wmv',
  '.pdf': 'application/pdf',
});
const WORKSPACE_CONTENT_TYPES_BY_FILENAME = Object.freeze({
  '.dockerignore': 'text/plain; charset=utf-8',
  '.editorconfig': 'text/plain; charset=utf-8',
  '.env': 'text/plain; charset=utf-8',
  '.gitignore': 'text/plain; charset=utf-8',
  '.npmrc': 'text/plain; charset=utf-8',
  'authors': 'text/plain; charset=utf-8',
  'changelog': 'text/plain; charset=utf-8',
  'cmakelists.txt': 'text/plain; charset=utf-8',
  'containerfile': 'text/plain; charset=utf-8',
  'dockerfile': 'text/plain; charset=utf-8',
  'gnumakefile': 'text/plain; charset=utf-8',
  'license': 'text/plain; charset=utf-8',
  'makefile': 'text/plain; charset=utf-8',
  'readme': 'text/plain; charset=utf-8',
});
const WORKSPACE_MARKDOWN_EXTENSIONS = new Set(['.md', '.mdx', '.markdown']);
const WORKSPACE_PREVIEW_LANGUAGE_BY_EXTENSION = Object.freeze({
  '.md': 'markdown',
  '.mdx': 'markdown',
  '.markdown': 'markdown',
  '.txt': 'plaintext',
  '.rst': 'plaintext',
  '.adoc': 'plaintext',
  '.asciidoc': 'plaintext',
  '.tex': 'plaintext',
  '.bib': 'plaintext',
  '.json': 'json',
  '.jsonl': 'plaintext',
  '.ndjson': 'plaintext',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.jsx': 'javascript',
  '.css': 'css',
  '.scss': 'scss',
  '.sass': 'scss',
  '.less': 'less',
  '.vue': 'xml',
  '.svelte': 'xml',
  '.html': 'xml',
  '.xml': 'xml',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.toml': 'toml',
  '.ini': 'ini',
  '.conf': 'plaintext',
  '.cfg': 'plaintext',
  '.properties': 'plaintext',
  '.csv': 'plaintext',
  '.tsv': 'plaintext',
  '.sql': 'sql',
  '.graphql': 'graphql',
  '.gql': 'graphql',
  '.proto': 'plaintext',
  '.thrift': 'plaintext',
  '.sol': 'plaintext',
  '.ps1': 'powershell',
  '.psm1': 'powershell',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'bash',
  '.fish': 'bash',
  '.bat': 'dos',
  '.cmd': 'dos',
  '.go': 'go',
  '.py': 'python',
  '.java': 'java',
  '.rb': 'ruby',
  '.php': 'php',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.hpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.hh': 'cpp',
  '.hxx': 'cpp',
  '.cs': 'csharp',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.swift': 'swift',
  '.m': 'objectivec',
  '.mm': 'objectivec',
  '.scala': 'plaintext',
  '.groovy': 'plaintext',
  '.dart': 'plaintext',
  '.zig': 'plaintext',
  '.ex': 'plaintext',
  '.exs': 'plaintext',
  '.erl': 'plaintext',
  '.hrl': 'plaintext',
  '.fs': 'plaintext',
  '.fsx': 'plaintext',
  '.vb': 'plaintext',
  '.pl': 'plaintext',
  '.pm': 'plaintext',
  '.lua': 'lua',
  '.r': 'r',
  '.clj': 'plaintext',
  '.cljs': 'plaintext',
  '.hs': 'plaintext',
  '.ml': 'plaintext',
  '.mli': 'plaintext',
  '.rs': 'rust',
  '.lock': 'plaintext',
  '.log': 'plaintext',
});
const WORKSPACE_PREVIEW_LANGUAGE_BY_FILENAME = Object.freeze({
  '.dockerignore': 'plaintext',
  '.editorconfig': 'ini',
  '.env': 'plaintext',
  '.gitignore': 'plaintext',
  '.npmrc': 'ini',
  'authors': 'plaintext',
  'changelog': 'plaintext',
  'cmakelists.txt': 'plaintext',
  'containerfile': 'plaintext',
  'dockerfile': 'plaintext',
  'gnumakefile': 'plaintext',
  'license': 'plaintext',
  'makefile': 'plaintext',
  'readme': 'plaintext',
});
const WORKSPACE_CODE_EXTENSIONS = new Set(Object.keys(WORKSPACE_PREVIEW_LANGUAGE_BY_EXTENSION)
  .filter((ext) => !WORKSPACE_MARKDOWN_EXTENSIONS.has(ext)));
const WORKSPACE_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico', '.bmp', '.avif']);
const WORKSPACE_VIDEO_EXTENSIONS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi', '.ogv', '.wmv']);
const WORKSPACE_AUDIO_EXTENSIONS = new Set(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.oga', '.opus', '.flac', '.weba']);

export function workspaceContentType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  const filename = path.basename(String(filePath || '')).toLowerCase();
  return WORKSPACE_CONTENT_TYPES[ext]
    || WORKSPACE_CONTENT_TYPES_BY_FILENAME[filename]
    || 'application/octet-stream';
}

export function previewLanguageForWorkspaceFile(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  const filename = path.basename(String(filePath || '')).toLowerCase();
  return WORKSPACE_PREVIEW_LANGUAGE_BY_EXTENSION[ext]
    || WORKSPACE_PREVIEW_LANGUAGE_BY_FILENAME[filename]
    || null;
}

export function readWorkspaceFilePreviewBuffer(filePath, size) {
  const safeSize = Number.isFinite(Number(size)) ? Math.max(0, Number(size)) : 0;
  const targetBytes = Math.min(MAX_WORKSPACE_PREVIEW_BYTES + 1, Math.max(1, safeSize));
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(targetBytes);
    const bytesRead = fs.readSync(fd, buffer, 0, targetBytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

export function isLikelyBinaryPreviewBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return false;
  const sampleLength = Math.min(buffer.length, WORKSPACE_PREVIEW_BINARY_SAMPLE_BYTES);
  if (!sampleLength) return false;
  let suspicious = 0;
  for (let i = 0; i < sampleLength; i += 1) {
    const byte = buffer[i];
    if (byte === 0) return true;
    if (byte < 9) suspicious += 1;
    else if (byte > 13 && byte < 32) suspicious += 1;
  }
  return (suspicious / sampleLength) > 0.3;
}

export function isLikelyTextContentType(contentType) {
  const value = String(contentType || '').toLowerCase();
  if (!value) return false;
  if (value.startsWith('text/')) return true;
  return value.includes('json')
    || value.includes('javascript')
    || value.includes('xml')
    || value.includes('yaml')
    || value.includes('toml');
}

export function workspacePreviewKindForMeta(filePath, contentType) {
  const normalizedPath = String(filePath || '');
  const normalizedExt = path.extname(normalizedPath).toLowerCase();
  const filename = path.basename(normalizedPath).toLowerCase();
  const normalizedType = String(contentType || '').toLowerCase();
  if (WORKSPACE_MARKDOWN_EXTENSIONS.has(normalizedExt)) return 'markdown';
  if (WORKSPACE_IMAGE_EXTENSIONS.has(normalizedExt) || normalizedType.startsWith('image/')) return 'image';
  if (WORKSPACE_VIDEO_EXTENSIONS.has(normalizedExt) || normalizedType.startsWith('video/')) return 'video';
  if (WORKSPACE_AUDIO_EXTENSIONS.has(normalizedExt) || normalizedType.startsWith('audio/')) return 'audio';
  if (normalizedExt === '.pdf' || normalizedType === 'application/pdf') return 'pdf';
  if (WORKSPACE_CODE_EXTENSIONS.has(normalizedExt) || WORKSPACE_PREVIEW_LANGUAGE_BY_FILENAME[filename]) return 'code';
  if (isLikelyTextContentType(normalizedType)) return 'text';
  return 'binary';
}
