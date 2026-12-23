// The explorer's upload flow, without the DOM: which files go up, which ask
// "Replace <name>?" first, and the short result line. The view hands in the
// relay call and the question; both are plain functions here so the flow
// can be tested on its own.

const FOLDER_ERROR = 'A folder has that name';

/**
 * Upload `files` one after another.
 *
 * - `existing`: Map of the open folder's names to 'file' or 'dir', as listed.
 * - `upload(file, { overwrite })`: answers `{ ok, exists?, directory?, error? }`
 *   (the relay's answer) or throws when the relay cannot be reached.
 * - `askReplace(name)`: resolves true to replace, false to skip.
 *
 * A listed file asks before its bytes are sent; a file the listing did not
 * show yet (it appeared meanwhile) asks when the relay answers `exists`. A
 * folder of that name is never replaced. Skip leaves that one file out; the
 * others go on. Answers `{ uploaded, skipped, errors: [{ name, error }] }`.
 */
export async function runExplorerUploads({ files = [], existing = new Map(), upload, askReplace }) {
  const known = new Map(existing);
  const summary = { uploaded: 0, skipped: 0, errors: [] };
  for (const file of files) {
    const name = String(file?.name || '');
    if (known.get(name) === 'dir') {
      summary.errors.push({ name, error: FOLDER_ERROR });
      continue;
    }
    let overwrite = false;
    if (known.get(name) === 'file') {
      if (!(await askReplace(name))) {
        summary.skipped += 1;
        continue;
      }
      overwrite = true;
    }
    let result;
    try {
      result = await upload(file, { overwrite });
      if (!result?.ok && result?.exists && !overwrite) {
        if (!(await askReplace(name))) {
          summary.skipped += 1;
          continue;
        }
        result = await upload(file, { overwrite: true });
      }
    } catch (error) {
      result = { ok: false, error: error?.message || 'Upload failed' };
    }
    if (result?.ok) {
      summary.uploaded += 1;
      known.set(name, 'file');
    } else {
      summary.errors.push({ name, error: result?.directory ? FOLDER_ERROR : String(result?.error || 'Upload failed') });
    }
  }
  return summary;
}

/** "2 uploaded, 1 skipped, 1 failed (a.txt: A folder has that name)". */
export function uploadSummaryText({ uploaded = 0, skipped = 0, errors = [] } = {}) {
  const parts = [`${uploaded} uploaded`];
  if (skipped) parts.push(`${skipped} skipped`);
  if (errors.length) {
    const first = errors.slice(0, 3).map((entry) => `${entry.name}: ${entry.error}`).join('; ');
    parts.push(`${errors.length} failed (${first}${errors.length > 3 ? '; …' : ''})`);
  }
  return parts.join(', ');
}

/**
 * The files of a drop, and how many folders it held. Folders are found
 * through the drop's entries where the browser offers them; they are
 * counted and left out (folder upload is not offered).
 */
export function splitDroppedItems(dataTransfer) {
  const files = [];
  let folders = 0;
  const items = Array.from(dataTransfer?.items || []).filter((item) => String(item?.kind || '') === 'file');
  if (items.length) {
    for (const item of items) {
      const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null;
      if (entry?.isDirectory) {
        folders += 1;
        continue;
      }
      const file = item.getAsFile?.();
      if (file) files.push(file);
    }
    return { files, folders };
  }
  return { files: Array.from(dataTransfer?.files || []).filter(Boolean), folders };
}

/** The open folder's listed names, for `runExplorerUploads`. */
export function listedNamesOf(node) {
  const names = new Map();
  for (const child of Array.isArray(node?.children) ? node.children : []) {
    const name = String(child?.name || '');
    if (name) names.set(name, child.type === 'dir' ? 'dir' : 'file');
  }
  return names;
}
