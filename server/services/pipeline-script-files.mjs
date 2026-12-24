'use strict';

/**
 * A script step that runs one of its pipeline's own scripts (`script:`):
 * the program that runs it and the files it reads.
 *
 * - Program: `auto` reads the file ending (shared/pipeline-local-segments.mjs
 *   autoScriptProgram); a named program is looked for when the step starts,
 *   in the PATH a script step gets, as SCRIPT_PROGRAM_TABLE lists it. Node is
 *   the relay's own. A program list is the program and its own arguments; its
 *   program is looked for the same way when it is a bare name or an absolute
 *   path. Not found: `script_program` with what was looked for. What runs is
 *   always `<program...> <script path> <args...>`; a file with a `#!` line
 *   (POSIX, `auto`) is its own program. cmd (named, or a list whose program
 *   is cmd) gets the line it reads built here (cmdCommand).
 * - Files: every script the run keeps goes into `<run dir>/<step id>.scripts/`,
 *   written fresh for each attempt (the folder removed first). UTF-8 as
 *   stored (LF); `.cmd` and `.bat` get CRLF, `.ps1` a BOM (Windows
 *   PowerShell 5.1 reads a file without one in the ANSI code page). Mode
 *   0700 on POSIX, so a `#!` file can be the program.
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { SCRIPT_PROGRAMS, autoScriptProgram, isCmdProgram, scriptNameProblem } from '../../shared/pipeline-local-segments.mjs';

const POWERSHELL_ARGS = Object.freeze(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File']);

// What each named program runs, per platform: the candidates in order (the
// first found wins), each the executable's name and its own arguments, then
// the arguments before the script path. Node is the relay's own (no lookup).
export const SCRIPT_PROGRAM_TABLE = Object.freeze({
  python: Object.freeze({ posix: [['python3'], ['python']], win32: [['py', '-3'], ['python']], before: [] }),
  bash: Object.freeze({ posix: [['bash']], win32: [['bash']], before: [] }),
  powershell: Object.freeze({ posix: [['pwsh']], win32: [['pwsh'], ['powershell']], before: POWERSHELL_ARGS }),
  cmd: Object.freeze({ posix: [], win32: [['cmd', '/d', '/s', '/c']], before: [] }),
});

const failure = (code, message) => ({ ok: false, code, message: String(message).slice(0, 2000) });
const pathFor = (platform) => (platform === 'win32' ? path.win32 : path.posix);

/** The PATH of `env` (Windows: any case of the name). */
export function envPath(env, platform = process.platform) {
  if (!env || typeof env !== 'object') return '';
  if (platform !== 'win32') return typeof env.PATH === 'string' ? env.PATH : '';
  const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH');
  return key && typeof env[key] === 'string' ? env[key] : '';
}

// The App Installer's stand-in for a Python not installed yet: it only opens
// the Store.
const STORE_PLACEHOLDER = 'appinstallerpythonredirector.exe';

/**
 * Windows: whether `file` is an app-execution alias that starts a program,
 * as a program from the Microsoft Store is in the WindowsApps folder. stat
 * cannot open one (EACCES); readlink answers the packaged .exe it starts,
 * below a WindowsApps folder, and fails on anything that is no link. The App
 * Installer's placeholder is no program.
 */
export function isAppExecutionAlias(file, fsImpl = fs) {
  let target;
  try {
    target = fsImpl.readlinkSync(file);
  } catch {
    return false;
  }
  if (typeof target !== 'string' || !path.win32.isAbsolute(target)) return false;
  const parts = path.win32.normalize(target).toLowerCase().split('\\');
  const exe = parts.pop();
  return exe.endsWith('.exe') && exe !== STORE_PLACEHOLDER && parts.includes('windowsapps');
}

/** Whether `file` is a program a step can start (POSIX: executable; Windows: also an app-execution alias). */
export function defaultIsFile(platform, fsImpl = fs) {
  return (file) => {
    try {
      if (!fsImpl.statSync(file).isFile()) return false;
      if (platform !== 'win32') fsImpl.accessSync(file, fs.constants.X_OK);
      return true;
    } catch (error) {
      return platform === 'win32' && error?.code === 'EACCES' && isAppExecutionAlias(file, fsImpl);
    }
  };
}

/**
 * Where `name` is as a step's spawn finds it: an absolute path when it is a
 * file (POSIX: executable), a bare name looked up in `env`'s PATH (Windows:
 * with .com, then .exe, when it has no ending), else null. A relative path
 * with a folder in it is the working directory's and is answered as given.
 */
export function findExecutable(name, { platform = process.platform, env = process.env, isFile = defaultIsFile(platform) } = {}) {
  const wanted = typeof name === 'string' ? name.trim() : '';
  if (!wanted || wanted.includes('\0')) return null;
  const pathImpl = pathFor(platform);
  if (pathImpl.isAbsolute(wanted)) return isFile(wanted) ? wanted : null;
  const hasFolder = wanted.includes('/') || (platform === 'win32' && wanted.includes('\\'));
  if (hasFolder) return wanted;
  const names = platform === 'win32' && !pathImpl.extname(wanted) ? [`${wanted}.com`, `${wanted}.exe`] : [wanted];
  for (const dir of envPath(env, platform).split(pathImpl.delimiter)) {
    const folder = dir.trim().replace(/^"(.*)"$/, '$1');
    if (!folder || !pathImpl.isAbsolute(folder)) continue;
    for (const candidate of names) {
      const full = pathImpl.join(folder, candidate);
      if (isFile(full)) return full;
    }
  }
  return null;
}

/**
 * The program part of a stored script's command: { ok: true, argv, cmd }
 * (argv goes before the script path; cmd: cmd runs it and reads its line
 * again, the named program or a list whose program is cmd on Windows),
 * or a `script_program` failure. `program`: auto, a SCRIPT_PROGRAMS name or
 * a filled list; `shebang`: the code starts with `#!`.
 */
export function resolveScriptProgram({
  program = 'auto',
  name,
  shebang = false,
  platform = process.platform,
  env = process.env,
  execPath = process.execPath,
  isFile = defaultIsFile(platform),
} = {}) {
  const find = (file) => findExecutable(file, { platform, env, isFile });
  if (Array.isArray(program)) {
    const [first, ...rest] = program;
    const found = find(first);
    if (!found) return failure('script_program', `program ${first} was not found on this relay (looked for ${first} in the PATH of a script step)`);
    return { ok: true, argv: [found, ...rest], cmd: platform === 'win32' && isCmdProgram(first) };
  }
  let chosen = program;
  if (chosen === 'auto') {
    const auto = autoScriptProgram(name, { platform, shebang });
    if (auto.problem) return failure('script_program', auto.problem);
    chosen = auto.program;
  }
  if (chosen === 'self') return { ok: true, argv: [], cmd: false };
  if (chosen === 'node') return { ok: true, argv: [execPath], cmd: false };
  const row = SCRIPT_PROGRAM_TABLE[chosen];
  if (!row) return failure('script_program', `program must be one of ${SCRIPT_PROGRAMS.join(', ')}, or a list`);
  if (chosen === 'cmd' && platform !== 'win32') return failure('script_program', 'program cmd runs on Windows only');
  const candidates = platform === 'win32' ? row.win32 : row.posix;
  for (const [file, ...own] of candidates) {
    const found = find(file);
    if (found) return { ok: true, argv: [found, ...own, ...row.before], cmd: chosen === 'cmd' };
  }
  const looked = candidates.map((entry) => entry[0]).join(', ');
  return failure('script_program', `program ${chosen} was not found on this relay (looked for ${looked} in the PATH of a script step)`);
}

/**
 * What each program of SCRIPT_PROGRAMS finds on this relay, for the segment
 * panel: { <program>: { found: <executable name> | null } }. `auto` depends on
 * the script, so it is always null.
 */
export function scriptProgramsFound({ platform = process.platform, env = process.env, isFile = defaultIsFile(platform) } = {}) {
  const programs = {};
  for (const program of SCRIPT_PROGRAMS) {
    let found = null;
    if (program === 'node') {
      found = 'node';
    } else if (SCRIPT_PROGRAM_TABLE[program]) {
      const candidates = platform === 'win32' ? SCRIPT_PROGRAM_TABLE[program].win32 : SCRIPT_PROGRAM_TABLE[program].posix;
      found = candidates.map((entry) => entry[0]).find((file) => findExecutable(file, { platform, env, isFile })) || null;
    }
    programs[program] = { found };
  }
  return programs;
}

/**
 * The command of a script cmd runs: cmd reads its line itself, so the line is
 * built here (spawned with windowsVerbatimArguments). The program's own
 * arguments go as they are (quoted when they hold a space); the script path
 * and the arguments each in quotes, all of them in one more pair when the
 * line goes on right after /c or /k: cmd then takes off the first and the
 * last quote (with /s always, without it when the line holds more than two).
 * No part holds a quote (SCRIPT_CMD_UNSAFE_RE), so none ends a quoted part;
 * cmd reads no backslash before a quote as an escape, so a trailing one stays.
 */
export function cmdCommand(argv, tail) {
  const [program, ...own] = argv;
  const quote = (part) => `"${part}"`;
  const parts = tail.map(quote).join(' ');
  const last = String(own[own.length - 1] || '').toLowerCase();
  const line = last === '/c' || last === '/k' ? quote(parts) : parts;
  return [program, ...own.map((part) => (/\s/.test(part) ? quote(part) : part)), line];
}

/** The folder of a step's scripts in its run folder. */
export const scriptsDirOf = (runDir, stepId) => path.join(runDir, `${stepId}.scripts`);

/** A script's bytes as written: `.cmd`/`.bat` with CRLF, `.ps1` with a BOM, else as stored. */
export function scriptFileContent(name, code) {
  const ending = path.extname(String(name)).toLowerCase();
  const source = String(code ?? '');
  if (ending === '.cmd' || ending === '.bat') return source.replace(/\r?\n/g, '\r\n');
  if (ending === '.ps1') return source.startsWith('\uFEFF') ? source : `\uFEFF${source}`;
  return source;
}

/**
 * Writes `files` ([{ name, code }]) into `dir`, which is removed first.
 * Throws when a name is no script name or the folder cannot be written.
 */
export async function writeScriptFiles(dir, files, { platform = process.platform, fsImpl = fs } = {}) {
  await fsImpl.promises.rm(dir, { recursive: true, force: true });
  await fsImpl.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  for (const { name, code } of files) {
    const problem = scriptNameProblem(name);
    if (problem) throw new Error(`${name}: ${problem}`);
    const file = path.join(dir, name);
    await fsImpl.promises.writeFile(file, scriptFileContent(name, code), { encoding: 'utf8', flag: 'wx', mode: 0o700 });
    // The umask may have taken the execute bit.
    if (platform !== 'win32') await fsImpl.promises.chmod(file, 0o700);
  }
}
