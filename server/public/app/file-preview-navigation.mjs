const EXTERNAL_SCHEME = /^[a-z][a-z\d+.-]*:/i;

function decodeFragment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// The root a previewed file's path starts with: a drive (`C:/`), `/` for an
// absolute POSIX path, or none for a path inside the workspace. `..` never
// climbs above it.
function splitRoot(path) {
  const drive = /^([A-Za-z]:)(?:\/|$)/.exec(path);
  if (drive) return { root: `${drive[1]}/`, rest: path.slice(drive[0].length) };
  if (path.startsWith('/')) return { root: '/', rest: path };
  return { root: '', rest: path };
}

function resolveRelativePath(currentPath, hrefPath) {
  const { root, rest } = splitRoot(String(currentPath || '').replace(/\\/g, '/'));
  const baseParts = rest.split('/').filter(Boolean);
  baseParts.pop();
  const targetParts = String(hrefPath || '').replace(/\\/g, '/').split('/');
  for (const part of targetParts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!baseParts.length) return '';
      baseParts.pop();
      continue;
    }
    baseParts.push(part);
  }
  return baseParts.length ? `${root}${baseParts.join('/')}` : '';
}

// `path?query#fragment` of a relative address, its path decoded (a file
// name written `my%20shot.png` names `my shot.png`).
function splitAddress(value) {
  const hashIndex = value.indexOf('#');
  const head = hashIndex >= 0 ? value.slice(0, hashIndex) : value;
  const hash = hashIndex >= 0 ? value.slice(hashIndex) : '';
  const queryIndex = head.indexOf('?');
  const pathPart = queryIndex >= 0 ? head.slice(0, queryIndex) : head;
  const query = queryIndex >= 0 ? head.slice(queryIndex) : '';
  return { path: decodeFragment(pathPart), query, hash };
}

export function resolveFilePreviewLink(rawHref, currentPath) {
  const href = String(rawHref || '').trim();
  if (!href) return { kind: 'none' };
  if (href.startsWith('#')) return { kind: 'fragment', fragment: decodeFragment(href.slice(1)) };
  if (href.startsWith('//') || EXTERNAL_SCHEME.test(href)) return { kind: 'external', href };

  const { path: pathPart, hash } = splitAddress(href);
  const fragment = hash ? decodeFragment(hash.slice(1)) : '';
  if (/^[\\/]/.test(pathPart)) return { kind: 'none' };

  const path = resolveRelativePath(currentPath, pathPart);
  return path ? { kind: 'file', path, fragment } : { kind: 'none' };
}

/**
 * A relative `src` in a previewed markdown file, resolved against that
 * file's own folder (as GitHub does): `{ kind: 'file', path, suffix }` with
 * the query and fragment as written. Absolute, `data:`, protocol-relative,
 * root-relative and fragment-only addresses are `{ kind: 'keep' }` (left to
 * the page's usual handling); a path that climbs above the file's root is
 * `{ kind: 'none' }` and loads nothing.
 */
export function resolveFilePreviewAsset(rawSrc, currentPath) {
  const src = String(rawSrc || '').trim();
  if (!src || src.startsWith('#') || src.startsWith('//') || EXTERNAL_SCHEME.test(src) || /^[\\/]/.test(src)) {
    return { kind: 'keep' };
  }
  if (!String(currentPath || '').trim()) return { kind: 'keep' };
  const { path: pathPart, query, hash } = splitAddress(src);
  if (!pathPart) return { kind: 'keep' };
  const path = resolveRelativePath(currentPath, pathPart);
  return path ? { kind: 'file', path, suffix: `${query}${hash}` } : { kind: 'none' };
}

export function markdownHeadingId(text) {
  return String(text || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
