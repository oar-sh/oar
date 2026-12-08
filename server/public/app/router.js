import { versionedFileHref } from './file-version.mjs';
import { deferFileSrc, setFileSrc, withCachedFileCapability } from './file-capability.mjs';
import {
  BASE,
  escHtml,
  workspaceRootName,
  workspaceRootEntrySet,
  WORKSPACE_FILE_EXTENSIONS,
  serverPlatform,
} from './store.js';
import { isRemotePreviewSource } from './external-link-policy.mjs';
import { mathAppliesTo, setMathEnabled, texForKatex } from './markdown-math.mjs';
import { resolveFilePreviewAsset } from './file-preview-navigation.mjs';
import { isDataUrl, mediaSourceUrl, pictureUrl } from './picture-source.mjs';

export function workspaceMentionRegex() {
  return /(?:[A-Za-z]:[\\/])?(?:\.{1,2}[\\/])?(?:[A-Za-z0-9._-]+[\\/])*[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,16}/g;
}

export function normalizeWorkspaceMentionPath(rawText) {
  const original = String(rawText || '');
  const cleaned = original
    .trim()
    .replace(/^['"`([{<]+/, '')
    .replace(/[)\]}>:;,.!?'"`]+$/, '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/');
  if (!cleaned) return '';
  const lowered = cleaned.toLowerCase();
  if (lowered.startsWith('http://') || lowered.startsWith('https://') || lowered.startsWith('api/')) return '';
  const hadDrivePrefix = /^[A-Za-z]:[\\/]/.test(original.trim());
  const hadLeadingSlash = /^[\\/]/.test(original.trim());
  let parts = cleaned.split('/').filter(Boolean);
  if (!parts.length) return '';
  if (/^[a-z]:$/i.test(parts[0])) {
    parts = parts.slice(1);
  }
  if (!parts.length) return '';
  if (workspaceRootName) {
    const idx = parts.findIndex((part) => part.toLowerCase() === workspaceRootName);
    if (idx >= 0) {
      parts = parts.slice(idx + 1);
    }
  }
  if (!parts.length) return '';
  if ((hadDrivePrefix || hadLeadingSlash) && !workspaceRootEntrySet.has(parts[0].toLowerCase())) {
    const firstRootIdx = parts.findIndex((part) => workspaceRootEntrySet.has(part.toLowerCase()));
    if (firstRootIdx > 0) {
      parts = parts.slice(firstRootIdx);
    }
  }
  if (!parts.length) return '';
  if (parts.some((part) => part === '.' || part === '..')) return '';
  return parts.join('/');
}

export function isLikelyWorkspaceFileMention(rawText) {
  const normalized = normalizeWorkspaceMentionPath(rawText);
  if (!normalized) return false;
  const ext = normalized.includes('.') ? normalized.slice(normalized.lastIndexOf('.') + 1).toLowerCase() : '';
  return WORKSPACE_FILE_EXTENSIONS.has(ext);
}

export function workspaceFilePathFromText(rawText) {
  if (!isLikelyWorkspaceFileMention(rawText)) return '';
  return normalizeWorkspaceMentionPath(rawText);
}

export function workspaceFileHrefFromPath(rawPath) {
  const normalized = normalizeWorkspaceMentionPath(rawPath);
  if (!normalized) return '';
  const encodedPath = normalized.split('/').map((segment) => encodeURIComponent(segment)).join('/');
  if (!encodedPath) return '';
  return `${BASE}/api/files/${encodedPath}`;
}

export function workspaceFileHref(rawText) {
  const normalized = workspaceFilePathFromText(rawText);
  return normalized ? workspaceFileHrefFromPath(normalized) : '';
}

export function workspacePreviewApiPath(rawPath) {
  const normalized = normalizeWorkspaceMentionPath(rawPath);
  if (!normalized) return '';
  const encodedPath = normalized.split('/').map((segment) => encodeURIComponent(segment)).join('/');
  return `/api/files-preview/${encodedPath}`;
}

export function normalizeDriveBrowserPath(rawPath) {
  const value = String(rawPath || '').trim();
  if (!value) return '';
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return '';
  }
  const withoutNulls = decoded.replace(/\0/g, '');

  if (serverPlatform !== 'win32') {
    const linuxNorm = withoutNulls
      .replace(/\\/g, '/')
      .replace(/\/+/g, '/')
      .trimEnd()
      .replace(/(.)\/$/, '$1');
    if (!linuxNorm.startsWith('/')) return '';
    if (linuxNorm.includes('/../') || linuxNorm.endsWith('/..')) return '';
    return linuxNorm || '/';
  }

  const normalized = withoutNulls
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .trim()
    .replace(/\/+$/, '');
  if (!normalized) return '';
  if (!/^[A-Za-z]:(?:\/.*)?$/.test(normalized)) return '';
  const drive = `${normalized.slice(0, 1).toUpperCase()}:`;
  const rest = normalized.slice(2).replace(/^\/+/, '');
  return rest ? `${drive}/${rest}` : drive;
}

/**
 * `version` is the file's version token when the caller knows it (a preview
 * carries one): the address then changes with the file, so an older copy
 * cannot be served for it. The server ignores the parameter.
 */
export function driveFileHrefFromPath(rawPath, version = '') {
  const normalized = normalizeDriveBrowserPath(rawPath);
  if (!normalized) return '';
  return versionedFileHref(`${BASE}/api/drives/file?path=${encodeURIComponent(normalized)}`, version);
}

/**
 * Recognize this app's own file-serving hrefs (the shapes
 * driveFileHrefFromPath / workspaceFileHrefFromPath emit, which embedded
 * message media points at after rewriting) and give back the original file
 * path, so a click on an inline image can reopen it in the file viewer.
 */
export function parseAppFileHref(rawSrc) {
  const value = String(rawSrc || '').trim();
  if (!value) return null;
  let parsed = null;
  try {
    parsed = new URL(value, window.location.origin);
  } catch {
    return null;
  }
  if (parsed.origin !== window.location.origin) return null;
  const base = String(BASE || '');
  const pathname = parsed.pathname || '';
  const appPath = base && pathname.startsWith(base) ? pathname.slice(base.length) : pathname;
  if (appPath === '/api/drives/file') {
    const path = String(parsed.searchParams.get('path') || '').trim();
    return path ? { kind: 'drive', path } : null;
  }
  if (appPath.startsWith('/api/files/')) {
    const path = appPath.slice('/api/files/'.length)
      .split('/')
      .map((segment) => {
        try {
          return decodeURIComponent(segment);
        } catch {
          return segment;
        }
      })
      .join('/');
    return path ? { kind: 'workspace', path } : null;
  }
  return null;
}

export function drivePreviewApiPath(rawPath) {
  const normalized = normalizeDriveBrowserPath(rawPath);
  if (!normalized) return '';
  return `/api/drives/files-preview?path=${encodeURIComponent(normalized)}`;
}

export function normalizeReferencePathForToken(kind, rawPath, source = 'workspace') {
  const tokenKind = String(kind || '').trim().toLowerCase();
  if (tokenKind !== 'file' && tokenKind !== 'folder') return '';
  const root = String(source || '').trim().toLowerCase();
  if (root === 'drives' || root === 'session') return normalizeDriveBrowserPath(rawPath);
  return normalizeWorkspaceMentionPath(rawPath);
}

export function buildReferenceToken(kind, rawPath, source = 'workspace') {
  const tokenKind = String(kind || '').trim().toLowerCase();
  if (tokenKind !== 'file' && tokenKind !== 'folder') return '';
  const normalizedPath = normalizeReferencePathForToken(tokenKind, rawPath, source);
  if (!normalizedPath) return '';
  return `@${tokenKind}:${normalizedPath}`;
}

export function buildWrappedReferenceToken(kind, rawPath, source = 'workspace') {
  const token = buildReferenceToken(kind, rawPath, source);
  if (!token) return '';
  return `\`${token}\``;
}

export async function copyTextToClipboard(value) {
  const text = String(value || '');
  if (!text) return false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    await navigator.clipboard.writeText(text);
    return true;
  }
  const input = document.createElement('textarea');
  input.value = text;
  input.setAttribute('readonly', 'readonly');
  input.style.position = 'fixed';
  input.style.left = '-9999px';
  document.body.appendChild(input);
  input.select();
  try {
    document.execCommand('copy');
    return true;
  } finally {
    document.body.removeChild(input);
  }
}

export async function copyReferenceTokenToClipboard(kind, rawPath, source = 'workspace') {
  const wrapped = buildWrappedReferenceToken(kind, rawPath, source);
  if (!wrapped) return false;
  try {
    await copyTextToClipboard(wrapped);
    return true;
  } catch {
    return false;
  }
}

export function isSafePreviewUrl(url, allowDataImage = false) {
  const value = String(url || '').trim();
  if (!value) return false;
  if (value.startsWith('#') || value.startsWith('/') || value.startsWith('./') || value.startsWith('../')) return true;
  try {
    const parsed = new URL(value, window.location.origin);
    const protocol = String(parsed.protocol || '').toLowerCase();
    if (protocol === 'http:' || protocol === 'https:' || protocol === 'mailto:') return true;
    if (allowDataImage && protocol === 'data:' && /^data:image\/(?:avif|gif|jpe?g|png|webp);/i.test(value)) return true;
  } catch {}
  return false;
}

const PREVIEW_ALLOWED_TAGS = new Set([
  'a', 'article', 'audio', 'b', 'blockquote', 'br', 'code', 'del', 'details', 'div', 'em',
  'figcaption', 'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img',
  'kbd', 'li', 'mark', 'ol', 'p', 'pre', 's', 'small', 'span', 'strong', 'sub',
  'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul', 'video',
]);
const PREVIEW_GLOBAL_ATTRIBUTES = new Set(['dir', 'lang', 'title']);
const PREVIEW_ALIGNMENT_VALUES = new Set(['left', 'center', 'right', 'justify']);
const PREVIEW_VERTICAL_ALIGNMENT_VALUES = new Set(['top', 'middle', 'bottom', 'baseline']);
const PREVIEW_DIMENSION_VALUE = /^(?:[1-9]\d{0,3}|100(?:\.0+)?%)$/;
const PREVIEW_SPAN_VALUE = /^[1-9]\d{0,2}$/;

function isAllowedPreviewAttribute(tagName, name, value) {
  if (PREVIEW_GLOBAL_ATTRIBUTES.has(name)) return true;
  if (name === 'href') return tagName === 'a' && isSafePreviewUrl(value, false);
  if (name === 'src') {
    if (tagName === 'img') return isSafePreviewUrl(value, true);
    return (tagName === 'video' || tagName === 'audio') && isSafePreviewUrl(value, false);
  }
  if (name === 'alt') return tagName === 'img';
  // The formula placeholders of markdown-math.mjs, filled in by renderMathInHtml.
  if (name === 'data-math') return tagName === 'span' && (value === 'inline' || value === 'display');
  if (name === 'data-tex') return tagName === 'span';
  if (name === 'controls' || name === 'muted' || name === 'loop') {
    return (tagName === 'video' || tagName === 'audio') && value === '';
  }
  if (name === 'playsinline') return tagName === 'video' && value === '';
  if (name === 'preload') return (tagName === 'video' || tagName === 'audio')
    && ['none', 'metadata', 'auto'].includes(value.toLowerCase());
  if (name === 'target') return tagName === 'a' && value === '_blank';
  if (name === 'rel') return tagName === 'a';
  if (name === 'align') return ['div', 'p', 'table', 'td', 'th', 'tr'].includes(tagName)
    && PREVIEW_ALIGNMENT_VALUES.has(value.toLowerCase());
  if (name === 'valign') return ['td', 'th', 'tr'].includes(tagName)
    && PREVIEW_VERTICAL_ALIGNMENT_VALUES.has(value.toLowerCase());
  if (name === 'width' || name === 'height') return ['img', 'table', 'td', 'th', 'video'].includes(tagName)
    && PREVIEW_DIMENSION_VALUE.test(value);
  if (name === 'rowspan' || name === 'colspan') return ['td', 'th'].includes(tagName)
    && PREVIEW_SPAN_VALUE.test(value);
  if (name === 'cellspacing' || name === 'cellpadding') return tagName === 'table'
    && /^(?:0|[1-9]\d{0,2})$/.test(value);
  if (name === 'loading') return tagName === 'img' && ['eager', 'lazy'].includes(value.toLowerCase());
  if (name === 'decoding') return tagName === 'img' && ['async', 'auto', 'sync'].includes(value.toLowerCase());
  if (name === 'open') return tagName === 'details' && value === '';
  return false;
}

// A picture, clip or sound from another origin is never loaded (see
// external-link-policy.mjs): sanitizePreviewHtml shows a link instead.

// What a remote picture, clip or sound becomes: a link to it (opens in a new
// tab, no opener, no referrer) saying what it was, the alt text or the address.
// Inside a link already, only the text: links do not nest.
function remoteMediaLinkReplacement(element, src) {
  const label = String(element.getAttribute('alt') || element.getAttribute('title') || '').trim() || src;
  if (element.closest('a')) return document.createTextNode(label);
  const link = document.createElement('a');
  link.setAttribute('href', src);
  link.setAttribute('target', '_blank');
  link.setAttribute('rel', 'noopener noreferrer');
  link.textContent = label;
  return link;
}

const EMBED_VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'm4v', 'mov']);
const EMBED_AUDIO_EXTENSIONS = new Set(['mp3', 'm4a', 'ogg', 'opus', 'wav', 'flac']);

// 'video' | 'audio' | '' for an already-safe embed src; drive/workspace hrefs
// carry the real file path in their `path` query parameter.
function mediaKindForEmbedSource(src) {
  const value = String(src || '').trim();
  if (!value || value.toLowerCase().startsWith('data:')) return '';
  let candidate = value;
  try {
    const parsed = new URL(value, window.location.origin);
    candidate = parsed.searchParams.get('path') || parsed.pathname;
  } catch {}
  const match = /\.([A-Za-z0-9]{1,5})$/.exec(String(candidate || '').trim());
  const extension = match ? match[1].toLowerCase() : '';
  if (EMBED_VIDEO_EXTENSIONS.has(extension)) return 'video';
  if (EMBED_AUDIO_EXTENSIONS.has(extension)) return 'audio';
  return '';
}

function convertImageToMediaElement(img, mediaTag, src) {
  const media = document.createElement(mediaTag);
  media.setAttribute('src', src);
  media.setAttribute('controls', '');
  media.setAttribute('preload', 'metadata');
  const alt = String(img.getAttribute('alt') || '').trim();
  if (alt) media.setAttribute('title', alt);
  if (mediaTag === 'video') {
    for (const dimension of ['width', 'height']) {
      const value = String(img.getAttribute(dimension) || '').trim();
      if (value) media.setAttribute(dimension, value);
    }
  }
  img.replaceWith(media);
  return media;
}

// Media the allow-list has no tags for, brought to the ones it has: a
// <picture> becomes its <img> showing the one address picture-source.mjs
// picks (OAR's theme, one srcset candidate), an <img srcset> too, and a
// <video> or <audio> without a src plays the <source> it can play. That
// address is a plain src and takes the usual path below (remote check, local
// resolve, safe URL, deferral); srcset, sizes and the sources are dropped.
function showPickedImage(img, picture = null) {
  const url = pictureUrl(img, picture);
  const ownSrc = String(img.getAttribute('src') || '').trim();
  // A data: address comes only from the img's own src, never from a srcset or
  // a <source>, whatever the parser let through.
  if (url && url.trim() !== ownSrc && !isDataUrl(url)) img.setAttribute('src', url);
  img.removeAttribute('srcset');
  img.removeAttribute('sizes');
}

function unwrapMediaSources(root) {
  for (const picture of Array.from(root.querySelectorAll('picture'))) {
    const img = picture.querySelector('img');
    if (!img) continue;
    // The nearest picture: in a nested one the inner picture's sources count,
    // as in the browser (pictureUrl uses them only when it is the img's parent).
    showPickedImage(img, img.closest('picture'));
    picture.replaceWith(img);
  }
  for (const img of Array.from(root.querySelectorAll('img[srcset], img[sizes]'))) showPickedImage(img);
  for (const media of Array.from(root.querySelectorAll('video, audio'))) {
    const url = mediaSourceUrl(media);
    if (url && !String(media.getAttribute('src') || '').trim()) media.setAttribute('src', url);
  }
  for (const source of Array.from(root.querySelectorAll('source'))) source.remove();
}

export function sanitizePreviewHtml(html) {
  const template = document.createElement('template');
  template.innerHTML = String(html || '');
  unwrapMediaSources(template.content);
  const nodes = Array.from(template.content.querySelectorAll('*'));
  for (const el of nodes) {
    let element = el;
    let tagName = String(element.tagName || '').toLowerCase();
    if (tagName === 'img' || tagName === 'video' || tagName === 'audio') {
      // Bare local absolute paths (C:\...\shot.png, /home/user/shot.png) are
      // resolved to the drive/workspace file route HERE, before the generic
      // attribute filter would strip them — this is what lets agents embed
      // media by plain path instead of a hand-encoded /api/drives/file URL.
      const rawSrc = String(element.getAttribute('src') || '').trim();
      // Another origin's picture, clip or sound is never loaded (see
      // isRemotePreviewSource): a link to it stands in its place.
      if (isSafePreviewUrl(rawSrc, tagName === 'img') && isRemotePreviewSource(rawSrc)) {
        element.replaceWith(remoteMediaLinkReplacement(element, rawSrc));
        continue;
      }
      // Only genuine local-path shapes may be resolved; anything else that
      // fails the safe-URL check (javascript:, vbscript:, …) must simply die,
      // not be laundered into a workspace href by the resolver.
      const looksLocalAbsolute = /^[A-Za-z]:[\\/]/.test(rawSrc) || rawSrc.startsWith('\\');
      const safeSrc = rawSrc && isSafePreviewUrl(rawSrc, tagName === 'img')
        ? rawSrc
        : (looksLocalAbsolute ? resolveLocalAssetUrl(rawSrc) : '');
      // The address the checks saw is the one that loads: trimmed as they trim
      // it, since the browser keeps a leading NBSP or BOM in an address.
      if (safeSrc && safeSrc !== element.getAttribute('src')) element.setAttribute('src', safeSrc);
      else if (!safeSrc && rawSrc) element.removeAttribute('src');
      if (tagName === 'img') {
        const mediaTag = mediaKindForEmbedSource(safeSrc);
        if (mediaTag) {
          element = convertImageToMediaElement(element, mediaTag, safeSrc);
          tagName = mediaTag;
        }
      }
    }
    if (!PREVIEW_ALLOWED_TAGS.has(tagName)) {
      element.replaceWith(document.createTextNode(element.textContent || ''));
      continue;
    }
    const attrs = Array.from(element.attributes || []);
    for (const attr of attrs) {
      const name = String(attr.name || '').toLowerCase();
      const value = String(attr.value || '').trim();
      if (!isAllowedPreviewAttribute(tagName, name, value)) {
        element.removeAttribute(attr.name);
      }
    }
    // A file by path loads with a file capability (`k`); without a cached
    // one the address waits in data-oar-file-src (file-capability.mjs).
    if (tagName === 'img' || tagName === 'video' || tagName === 'audio') deferFileSrc(element);
    if (tagName === 'a') {
      element.setAttribute('target', '_blank');
      element.setAttribute('rel', 'noopener noreferrer');
    }
  }
  return template.innerHTML;
}

// Rendered formulas by mode and TeX; null for one KaTeX refused. A streaming
// reply is rendered again with every delta, and its earlier formulas come
// from here. Only formulas set without macros are kept: one that defines a
// macro, or is set while the message has defined any, is set afresh each
// time, so no entry stands for a rendering under other definitions.
const MATH_HTML_CACHE_MAX = 500;
const mathHtmlCache = new Map();
const DEFINES_MACRO = /\\(?:def|gdef|edef|xdef|newcommand|renewcommand|providecommand|let|futurelet|global)\b/;

/**
 * `macros` is the message's own object: KaTeX writes `\def`, `\gdef` and
 * `\newcommand` into it (globalGroup), so a later formula of the same
 * message can use them. Nothing of it outlives one rendering.
 */
function katexHtml(tex, display, macros) {
  const cacheable = Object.keys(macros).length === 0 && !DEFINES_MACRO.test(tex);
  const key = `${display ? 'd' : 'i'}${tex}`;
  if (cacheable && mathHtmlCache.has(key)) return mathHtmlCache.get(key);
  let html = null;
  try {
    html = globalThis.katex.renderToString(texForKatex(tex), {
      displayMode: display,
      throwOnError: true,
      // Set, not left to KaTeX's default ('warn'): input LaTeX would not
      // take, and a character KaTeX has no metrics for (an emoji), is set
      // as well as it can be, without a console warning per render.
      strict: 'ignore',
      trust: false,
      // A command KaTeX does not trust (\href, \url, \includegraphics) is
      // set as its own name, in this colour: the text's, not red.
      errorColor: 'inherit',
      macros,
      globalGroup: true,
    });
  } catch {
    // Nothing KaTeX can set (an unknown command, a syntax error): the source
    // stays as it was written. Prose that got past the delimiter rules ends
    // here too, so it never shows as a broken formula.
  }
  if (!cacheable) return html;
  if (mathHtmlCache.size >= MATH_HTML_CACHE_MAX) mathHtmlCache.clear();
  mathHtmlCache.set(key, html);
  return html;
}

// Punctuation straight behind an inline formula: it stays on the formula's
// line, instead of opening the next one alone.
const TRAILING_MARKS = /^[.,;:!?)\]}…"'”’»。，、；：！？）]{1,3}/;

function keepTrailingMarksWithFormula(placeholder) {
  const next = placeholder.nextSibling;
  if (!next || next.nodeType !== 3) return;
  const marks = TRAILING_MARKS.exec(next.data);
  if (!marks) return;
  const wrapper = document.createElement('span');
  wrapper.className = 'math-tail';
  placeholder.parentNode.insertBefore(wrapper, placeholder);
  wrapper.appendChild(placeholder);
  wrapper.appendChild(document.createTextNode(marks[0]));
  next.data = next.data.slice(marks[0].length);
  if (!next.data) next.remove();
}

/**
 * Fills the formula placeholders of markdown-math.mjs with KaTeX's rendering.
 * It runs after the sanitiser: KaTeX generates its own layout styles, which
 * are necessary for fractions, scripts and matrices and which that pass would
 * strip. Without KaTeX the placeholders stay, and read as the source.
 */
function renderMathInHtml(html) {
  if (!html.includes('data-math=')) return html;
  if (typeof globalThis.katex?.renderToString !== 'function' || !globalThis.document?.createElement) return html;

  const container = document.createElement('div');
  container.innerHTML = html;
  // The macros this message defines, in document order; fresh for every
  // rendering, so nothing carries over to another message or a later delta.
  const macros = {};
  for (const placeholder of container.querySelectorAll('span[data-math]')) {
    const display = placeholder.getAttribute('data-math') === 'display';
    const rendered = katexHtml(placeholder.getAttribute('data-tex') || '', display, macros);
    placeholder.removeAttribute('data-tex');
    if (rendered === null) {
      placeholder.classList.add('math-source');
      continue;
    }
    placeholder.innerHTML = rendered;
    if (!display) keepTrailingMarksWithFormula(placeholder);
  }
  return container.innerHTML;
}

export function renderMarkdownPreview(source, allowEmbeddedHtml) {
  const sourceText = String(source ?? '');
  const fallbackEscaped = `<p>${escHtml(sourceText).replace(/\n/g, '<br>')}</p>`;
  const markdown = globalThis.marked;
  if (!markdown || typeof markdown.parse !== 'function' || typeof markdown.Renderer !== 'function') {
    return fallbackEscaped;
  }
  // A message without a maths delimiter, or a very long one, is parsed
  // without the maths rules.
  setMathEnabled(mathAppliesTo(sourceText));
  if (allowEmbeddedHtml) {
    const parsed = markdown.parse(sourceText);
    if (typeof parsed !== 'string') return fallbackEscaped;
    return renderMathInHtml(sanitizePreviewHtml(parsed));
  }
  const renderer = new markdown.Renderer();
  renderer.html = (htmlToken) => {
    if (typeof htmlToken === 'string') return escHtml(htmlToken);
    if (htmlToken && typeof htmlToken === 'object') {
      return escHtml(htmlToken.raw ?? htmlToken.text ?? '');
    }
    return '';
  };
  const parsed = markdown.parse(sourceText, { renderer });
  if (typeof parsed !== 'string') return fallbackEscaped;
  return renderMathInHtml(sanitizePreviewHtml(parsed));
}

export function eventTargetElement(event) {
  const target = event?.target;
  if (target instanceof Element) return target;
  if (target && target.nodeType === Node.TEXT_NODE && target.parentElement) return target.parentElement;
  return null;
}

export function eventClosest(event, selector) {
  const target = eventTargetElement(event);
  if (target) {
    const closest = target.closest(selector);
    if (closest) return closest;
  }
  const path = typeof event?.composedPath === 'function' ? event.composedPath() : [];
  for (const entry of path) {
    if (entry instanceof Element && entry.matches(selector)) return entry;
  }
  return null;
}

export function buildLinkedTextFragment(text) {
  const source = String(text || '');
  const regex = workspaceMentionRegex();
  const fragment = document.createDocumentFragment();
  let lastIndex = 0;
  let changed = false;
  let match = null;
  while ((match = regex.exec(source)) !== null) {
    const mention = match[0];
    const workspacePath = workspaceFilePathFromText(mention);
    // A link drawn again carries the `k` the page already holds for it
    // (file-capability.mjs), so the same text renders the same.
    const href = workspacePath ? withCachedFileCapability(workspaceFileHrefFromPath(workspacePath)) : '';
    if (!workspacePath || !href) continue;
    if (match.index > lastIndex) {
      fragment.appendChild(document.createTextNode(source.slice(lastIndex, match.index)));
    }
    const anchor = document.createElement('a');
    anchor.href = href;
    anchor.className = 'workspace-file-link';
    anchor.dataset.workspacePath = workspacePath;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    anchor.textContent = mention;
    fragment.appendChild(anchor);
    lastIndex = match.index + mention.length;
    changed = true;
  }
  if (!changed) return null;
  if (lastIndex < source.length) {
    fragment.appendChild(document.createTextNode(source.slice(lastIndex)));
  }
  return fragment;
}

export function linkifyWorkspaceMentionsInNode(root) {
  if (!root) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node?.nodeValue || !String(node.nodeValue).trim()) return NodeFilter.FILTER_REJECT;
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      const tag = String(parent.tagName || '').toUpperCase();
      if (tag === 'A' || tag === 'CODE' || tag === 'PRE' || tag === 'SCRIPT' || tag === 'STYLE') {
        return NodeFilter.FILTER_REJECT;
      }
      if (parent.closest?.('.msg-attachment')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  const textNodes = [];
  while (walker.nextNode()) textNodes.push(walker.currentNode);
  for (const node of textNodes) {
    const fragment = buildLinkedTextFragment(node.nodeValue || '');
    if (fragment) node.parentNode.replaceChild(fragment, node);
  }
}

function shouldRewriteLocalAssetUrl(rawValue) {
  const value = String(rawValue || '').trim();
  if (!value) return false;
  const lowered = value.toLowerCase();
  const normalizedBase = String(BASE || '').trim().replace(/\/+$/, '').toLowerCase();
  if (
    lowered.startsWith('/api/')
    || lowered.startsWith('api/')
    || (normalizedBase && lowered.startsWith(`${normalizedBase}/api/`))
  ) {
    return false;
  }
  if (
    lowered.startsWith('http://')
    || lowered.startsWith('https://')
    || lowered.startsWith('data:')
    || lowered.startsWith('blob:')
    || lowered.startsWith('#')
  ) {
    return false;
  }
  return true;
}

function resolveLocalAssetUrl(rawValue, { preferDrive = false } = {}) {
  const value = String(rawValue || '').trim();
  if (!shouldRewriteLocalAssetUrl(value)) return '';
  const looksAbsolute = /^[\\/]/.test(value) || /^[A-Za-z]:[\\/]/.test(value);
  if (preferDrive || looksAbsolute) {
    const drivePath = normalizeDriveBrowserPath(value);
    if (drivePath) return driveFileHrefFromPath(drivePath);
  }
  const workspacePath = normalizeWorkspaceMentionPath(value);
  if (workspacePath) return workspaceFileHrefFromPath(workspacePath);
  if (!looksAbsolute) {
    const drivePath = normalizeDriveBrowserPath(value);
    if (drivePath) return driveFileHrefFromPath(drivePath);
  }
  return '';
}

/**
 * Points the media of rendered markdown at the relay's file routes.
 * `basePath` and `fileHref(path)` (a previewed file: its own path, and the
 * address of another file of its root): a relative `src` is resolved against
 * that file's folder, and one that climbs out of its root loads nothing.
 */
export function rewriteLocalAssetUrlsInNode(root, options = {}) {
  if (!(root instanceof Element)) return;
  const preferDrive = options?.preferDrive === true;
  const rewriteAnchors = options?.rewriteAnchors !== false;
  const basePath = typeof options?.fileHref === 'function' ? String(options.basePath || '') : '';
  const images = Array.from(root.querySelectorAll('img[src], video[src], audio[src]'));
  for (const img of images) {
    const rawSrc = img.getAttribute('src') || '';
    const relative = basePath ? resolveFilePreviewAsset(rawSrc, basePath) : { kind: 'keep' };
    if (relative.kind === 'none') {
      img.removeAttribute('src');
      continue;
    }
    const href = relative.kind === 'file' ? options.fileHref(relative.path) : '';
    const nextSrc = relative.kind === 'file'
      ? href && `${href}${relative.hash}`
      : resolveLocalAssetUrl(rawSrc, { preferDrive });
    if (nextSrc) setFileSrc(img, nextSrc);
    else if (relative.kind === 'file') img.removeAttribute('src');
  }
  if (!rewriteAnchors) return;
  const anchors = Array.from(root.querySelectorAll('a[href]'));
  for (const anchor of anchors) {
    const rawHref = anchor.getAttribute('href') || '';
    const nextHref = resolveLocalAssetUrl(rawHref, { preferDrive });
    if (!nextHref) continue;
    anchor.setAttribute('href', withCachedFileCapability(nextHref));
    anchor.setAttribute('target', '_blank');
    anchor.setAttribute('rel', 'noopener noreferrer');
  }
}

export function renderLinkedPlainText(text) {
  const source = String(text || '');
  const regex = workspaceMentionRegex();
  let html = '';
  let lastIndex = 0;
  let match = null;
  while ((match = regex.exec(source)) !== null) {
    const mention = match[0];
    const workspacePath = workspaceFilePathFromText(mention);
    const href = workspacePath ? withCachedFileCapability(workspaceFileHrefFromPath(workspacePath)) : '';
    html += escHtml(source.slice(lastIndex, match.index));
    if (workspacePath && href) {
      html += `<a href="${escHtml(href)}" class="workspace-file-link" data-workspace-path="${escHtml(workspacePath)}" target="_blank" rel="noopener noreferrer">${escHtml(mention)}</a>`;
    } else {
      html += escHtml(mention);
    }
    lastIndex = match.index + mention.length;
  }
  html += escHtml(source.slice(lastIndex));
  return html;
}
