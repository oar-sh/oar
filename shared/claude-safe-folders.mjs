// Safe folders (Settings → Security): folders the relay's owner lists, in
// which a delete that Claude Code marks as person-only runs without the
// Safety check card. Only deletes, and only when every path the command names
// lies strictly below a safe folder; anything else, and anything this module
// cannot read with certainty, keeps the card. Pure functions apart from the
// realpath function the caller hands in (fs.realpathSync.native by default
// in the worker); the platform and the home, data and config folders are
// handed in too, so Windows rules can be tested on any host.
//
// What counts as a delete:
// - Bash: one plain command (shared/import-session-guard.mjs, splitPlainCommand:
//   no chains, pipes, redirects, substitutions, variables or unquoted globs),
//   `rm` or `rmdir`, flags from -r -R -f -d -v (also together, as in -rf)
//   and --recursive --force --dir, `--` ending the flags. git clean is not
//   covered.
// - PowerShell: Remove-Item (or rm, del, ri, rd, rmdir, which are its aliases
//   on Windows) with exactly one path, positional (bound to -Path) or after
//   -Path or -LiteralPath, before, between or after the switches -Recurse and
//   -Force, each named in full; no `;` `|` `$` backtick `@` `&` `#` `,`,
//   brackets, braces, redirects or non-ASCII text anywhere, no wildcard in a
//   path (positional or -Path), no quoted word starting with `-`.
// Every path must be absolute (a relative one depends on a cwd the relay
// cannot see), hold no `.` or `..` segment and no `.git` segment, and lie,
// both as written and after its symlinks and junctions are resolved, strictly
// below a safe folder: never the folder itself, a root, the home folder or a
// folder that holds it, the relay's data or config folder, or anything in or
// above them. UNC and device paths (`\\server`, `\\?\`, `\\.\`) are refused.

import path from 'node:path';

import { isInside, realPathOf, splitPlainCommand } from './import-session-guard.mjs';

export const SAFE_FOLDERS_MAX = 20;
export const SAFE_FOLDER_PATH_MAX = 1024;
export const SAFE_FOLDER_LABEL_MAX = 60;

const BASH_DELETE_COMMANDS = new Set(['rm', 'rmdir', '/bin/rm', '/bin/rmdir', '/usr/bin/rm', '/usr/bin/rmdir']);
const BASH_SHORT_FLAGS = /^-[rRfdv]+$/;
const BASH_LONG_FLAGS = new Set(['--recursive', '--force', '--dir']);

// Remove-Item and its Windows aliases. Off Windows, PowerShell has no rm, rd
// or rmdir alias (they are the system's own commands there).
const POWERSHELL_DELETE_COMMANDS = new Set(['remove-item', 'rm', 'del', 'ri', 'rd', 'rmdir']);
const POWERSHELL_DELETE_COMMANDS_POSIX = new Set(['remove-item', 'del', 'ri']);
const POWERSHELL_PATH_PARAMS = new Set(['-path', '-literalpath']);
const POWERSHELL_SWITCHES = new Set(['-recurse', '-force']);
// Anything PowerShell would do more with than split the line into words.
const POWERSHELL_REFUSED = /[;|$`&@#,(){}<>]|[^\x20-\x7e]/;

const DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/;
const CONTROL = /[\u0000-\u001f\u007f]/;

const pathsFor = (platform) => (platform === 'win32' ? path.win32 : path.posix);

// The form two paths are compared in: Windows compares without case.
function keyOf(value, platform) {
  const resolved = pathsFor(platform).resolve(value);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function inside(child, parent, platform) {
  return isInside(keyOf(child, platform), keyOf(parent, platform), pathsFor(platform));
}

function strictlyInside(child, parent, platform) {
  return inside(child, parent, platform) && keyOf(child, platform) !== keyOf(parent, platform);
}

function isRoot(value, platform) {
  const paths = pathsFor(platform);
  const resolved = paths.resolve(value);
  return paths.dirname(resolved) === resolved;
}

function isUncOrDevice(value) {
  return /^[\\/]{2}/.test(String(value ?? ''));
}

function segments(value) {
  return String(value ?? '').split(/[\\/]+/).filter(Boolean);
}

// `.git` in any case, also with the trailing dots and spaces Windows drops.
function hasGitSegment(value) {
  return segments(value).some((part) => part.replace(/[. ]+$/, '').toLowerCase() === '.git');
}

function hasDotSegment(value) {
  return segments(value).some((part) => part === '.' || part === '..');
}

/** Absolute in the platform's own sense: a drive path on Windows, `/…` elsewhere. */
function isAbsoluteFor(value, platform) {
  const text = String(value ?? '');
  if (platform === 'win32') return DRIVE_ABSOLUTE.test(text) && !text.slice(2).includes(':');
  return text.startsWith('/');
}

// ─── The setting ────────────────────────────────────────────────────────────

/** The stored list as it is read back: well-formed entries only. */
export function readSafeFoldersSetting(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value.slice(0, SAFE_FOLDERS_MAX)) {
    const folderPath = typeof entry?.path === 'string' ? entry.path : '';
    if (!folderPath || folderPath.length > SAFE_FOLDER_PATH_MAX || CONTROL.test(folderPath)) continue;
    const label = typeof entry?.label === 'string' && !CONTROL.test(entry.label)
      ? entry.label.slice(0, SAFE_FOLDER_LABEL_MAX)
      : '';
    out.push({ path: folderPath, label });
  }
  return out;
}

/** The safe-folder fields of every Claude settings payload. */
export function claudeSafeFoldersSettingsFields(settings = {}) {
  return { safeFolders: readSafeFoldersSetting(settings?.safeFolders), safeFoldersMax: SAFE_FOLDERS_MAX };
}

/**
 * Why `folder` (an absolute path, as typed) cannot be a safe folder, or ''.
 * It may not be or hold a root, the home folder or the relay's data or
 * config folder, nor lie in either of those two folders; both as written and
 * after its symlinks are resolved.
 */
export function safeFolderRefusal(folder, { platform = process.platform, homeDirs = [], dataDir = '', configDir = '', realpath } = {}) {
  const paths = pathsFor(platform);
  if (isUncOrDevice(folder)) return 'a network (UNC) or device path cannot be a safe folder';
  if (!isAbsoluteFor(folder, platform)) {
    return platform === 'win32' ? 'a safe folder must be a full path with its drive, such as C:\\work' : 'a safe folder must be a full path starting with /';
  }
  if (hasDotSegment(folder)) return 'a safe folder may not contain . or .. segments';
  if (hasGitSegment(folder)) return 'a safe folder may not lie in a .git folder';
  const forms = [paths.resolve(folder)];
  const real = typeof realpath === 'function' ? realPathOf(paths.resolve(folder), realpath, paths) : null;
  if (real) {
    if (isUncOrDevice(real)) return 'a safe folder may not resolve to a network (UNC) or device path';
    forms.push(real);
  }
  // Home and the two folders count as written and as they resolve.
  const withReal = (dir) => (dir ? [dir, typeof realpath === 'function' ? realPathOf(paths.resolve(dir), realpath, paths) : null].filter(Boolean) : []);
  const homes = homeDirs.flatMap(withReal);
  for (const form of forms) {
    if (isRoot(form, platform)) return 'a drive or filesystem root cannot be a safe folder';
    if (homes.some((home) => inside(home, form, platform))) return 'a safe folder may not be or hold the home folder';
    for (const [dir, name] of [[dataDir, 'data'], [configDir, 'config']]) {
      if (withReal(dir).some((form2) => inside(form2, form, platform) || inside(form, form2, platform))) {
        return `a safe folder may not be, hold or lie in the relay's ${name} folder`;
      }
    }
  }
  return '';
}

/**
 * A new list from the owner: {ok, folders} with each path resolved, or
 * {ok: false, error} naming the first entry that cannot be one.
 */
export function parseSafeFoldersUpdate(value, context = {}) {
  if (!Array.isArray(value)) return { ok: false, error: 'safeFolders must be a list' };
  if (value.length > SAFE_FOLDERS_MAX) return { ok: false, error: `At most ${SAFE_FOLDERS_MAX} safe folders` };
  const paths = pathsFor(context.platform || process.platform);
  const folders = [];
  const seen = new Set();
  for (const entry of value) {
    const raw = typeof entry === 'string' ? entry : entry?.path;
    const folderPath = typeof raw === 'string' ? raw.trim() : '';
    if (!folderPath) return { ok: false, error: 'Each safe folder needs a path' };
    if (folderPath.length > SAFE_FOLDER_PATH_MAX) return { ok: false, error: `A safe folder path is at most ${SAFE_FOLDER_PATH_MAX} characters` };
    if (CONTROL.test(folderPath)) return { ok: false, error: 'A safe folder path may not contain control characters' };
    const label = typeof entry?.label === 'string' ? entry.label.trim() : '';
    if (label.length > SAFE_FOLDER_LABEL_MAX) return { ok: false, error: `A safe folder label is at most ${SAFE_FOLDER_LABEL_MAX} characters` };
    if (CONTROL.test(label)) return { ok: false, error: 'A safe folder label may not contain control characters' };
    const refusal = safeFolderRefusal(folderPath, context);
    if (refusal) return { ok: false, error: `${folderPath}: ${refusal}` };
    const resolved = paths.resolve(folderPath);
    const key = keyOf(resolved, context.platform || process.platform);
    if (seen.has(key)) continue;
    seen.add(key);
    folders.push({ path: resolved, label });
  }
  return { ok: true, folders };
}

/**
 * The worker's copy, from a delivery's `claudeSafeFolders`: absent (an older
 * relay) keeps the last one; present replaces it, so a folder the owner
 * removed stops counting from the next delivery.
 */
export function resolveDeliveredSafeFolders(current, settings) {
  const delivered = settings?.claudeSafeFolders;
  if (!delivered || typeof delivered !== 'object' || Array.isArray(delivered)) return current;
  return {
    folders: readSafeFoldersSetting(delivered.folders),
    homeDir: typeof delivered.homeDir === 'string' ? delivered.homeDir : '',
    dataDir: typeof delivered.dataDir === 'string' ? delivered.dataDir : '',
    configDir: typeof delivered.configDir === 'string' ? delivered.configDir : '',
  };
}

// ─── The commands ───────────────────────────────────────────────────────────

/** The paths a Bash delete names, or null when it is not one this module reads. */
export function bashDeleteOperands(command) {
  const words = splitPlainCommand(command);
  if (!words || !words.length || !BASH_DELETE_COMMANDS.has(words[0])) return null;
  const operands = [];
  let flagsEnded = false;
  for (const word of words.slice(1)) {
    if (!flagsEnded && word === '--') { flagsEnded = true; continue; }
    if (!flagsEnded && word.startsWith('-') && word !== '-') {
      if (BASH_SHORT_FLAGS.test(word) || BASH_LONG_FLAGS.has(word)) continue;
      return null;
    }
    operands.push(word);
  }
  return operands.length ? operands : null;
}

// PowerShell words: plain, or wholly inside one pair of quotes with no quote
// within (so `'a''b'`, PowerShell's escaped quote, is refused, as is a quote
// in the middle of a word).
function splitPowerShellWords(command) {
  const text = String(command ?? '');
  if (!text.trim() || POWERSHELL_REFUSED.test(text)) return null;
  const words = [];
  let word = null;
  let quote = '';
  let closed = false;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) { quote = ''; closed = true; } else if (ch === '"' || ch === "'") return null;
      else word.text += ch;
      continue;
    }
    if (ch === ' ') {
      if (word) words.push(word);
      word = null;
      closed = false;
      continue;
    }
    if (closed) return null;
    if (ch === '"' || ch === "'") {
      if (word) return null;
      quote = ch;
      word = { text: '', quoted: true };
      continue;
    }
    word = word || { text: '', quoted: false };
    word.text += ch;
  }
  if (quote) return null;
  if (word) words.push(word);
  return words;
}

/** The path a PowerShell delete names, as [path], or null. */
export function powerShellDeleteOperands(command, { platform = process.platform } = {}) {
  const words = splitPowerShellWords(command);
  if (!words || !words.length || words[0].quoted) return null;
  const commands = platform === 'win32' ? POWERSHELL_DELETE_COMMANDS : POWERSHELL_DELETE_COMMANDS_POSIX;
  if (!commands.has(words[0].text.toLowerCase())) return null;
  // One path in all: positional (which PowerShell binds to -Path), -Path or
  // -LiteralPath. An unquoted word starting with `-` is a parameter, never a
  // path; a quoted one is refused, whichever PowerShell would take it for.
  let target = null;
  for (let i = 1; i < words.length; i += 1) {
    const word = words[i];
    const name = word.text.toLowerCase();
    if (name.startsWith('-') && word.quoted) return null;
    let param = '-path';
    let value = word;
    if (name.startsWith('-')) {
      if (POWERSHELL_SWITCHES.has(name)) continue;
      if (!POWERSHELL_PATH_PARAMS.has(name)) return null;
      param = name;
      value = words[i + 1];
      i += 1;
      if (!value || value.text.startsWith('-')) return null;
    }
    if (target !== null) return null;
    // -Path takes wildcards; -LiteralPath takes [ ] literally, never * or ?.
    if (param === '-path' ? /[*?[\]]/.test(value.text) : /[*?]/.test(value.text)) return null;
    target = value.text;
  }
  return target ? [target] : null;
}

/**
 * The safe folder that lets this person-only ask run without the card, as
 * {path, label}, or null. `context`: folders [{path, label}], homeDirs, dataDir,
 * configDir, platform, realpath.
 */
export function safeFolderForDelete(toolName, input, context = {}) {
  const { folders = [], homeDirs = [], dataDir = '', configDir = '', platform = process.platform, realpath } = context;
  if (!folders.length || typeof realpath !== 'function') return null;
  const command = typeof input?.command === 'string' ? input.command : '';
  let operands = null;
  if (toolName === 'Bash') operands = bashDeleteOperands(command);
  else if (toolName === 'PowerShell') operands = powerShellDeleteOperands(command, { platform });
  if (!operands) return null;
  const paths = pathsFor(platform);
  // Each safe folder as it resolves now; one that does not, or that is (or
  // has come to be) a folder no safe folder may be, counts for nothing.
  const usable = [];
  for (const folder of folders) {
    if (safeFolderRefusal(folder.path, { platform, homeDirs, dataDir, configDir, realpath })) continue;
    let real;
    try { real = realpath(folder.path); } catch { continue; }
    if (!real || isUncOrDevice(real)) continue;
    usable.push({ ...folder, real });
  }
  if (!usable.length) return null;
  const realHomes = homeDirs.filter(Boolean).flatMap((home) => [home, realPathOf(paths.resolve(home), realpath, paths)]).filter(Boolean);
  const guarded = [dataDir, configDir].filter(Boolean).flatMap((dir) => [dir, realPathOf(paths.resolve(dir), realpath, paths)]).filter(Boolean);
  let match = null;
  for (const operand of operands) {
    if (!operand || isUncOrDevice(operand) || !isAbsoluteFor(operand, platform)) return null;
    if (hasDotSegment(operand) || hasGitSegment(operand)) return null;
    const written = paths.resolve(operand);
    const real = realPathOf(written, realpath, paths);
    if (!real || isUncOrDevice(real) || hasGitSegment(real)) return null;
    for (const form of [written, real]) {
      if (isRoot(form, platform)) return null;
      if (realHomes.some((home) => inside(home, form, platform))) return null;
      if (guarded.some((dir) => inside(dir, form, platform) || inside(form, dir, platform))) return null;
    }
    const folder = usable.find((candidate) => strictlyInside(real, candidate.real, platform)
      && (strictlyInside(written, candidate.real, platform) || strictlyInside(written, candidate.path, platform)));
    if (!folder) return null;
    match = match || folder;
  }
  return match ? { path: match.path, label: match.label } : null;
}
