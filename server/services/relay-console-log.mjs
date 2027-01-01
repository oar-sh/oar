'use strict';

// The relay's console, kept in a file.
//
// The relay writes what it does to its console: a terminal, a tmux pane, a
// service manager's journal or nothing at all, depending on how it was
// started. After an incident or a restart that output is what one wants to
// read, so the runtime copies it into `<log dir>/relay-console.log`, with a
// time stamp per line and a size limit.
//
// The copy is taken from the console's methods rather than from stdout, so
// what a library writes to stdout directly stays out of it.

import fs from 'fs';
import path from 'path';
import { format } from 'util';

import { RELAY_CREDENTIAL_PATTERN } from '../../shared/relay-credentials.mjs';
import { openOwnerOnlyLog } from './data-dir-resolution.mjs';

export const RELAY_CONSOLE_LOG_FILE = 'relay-console.log';
// The supervisor's own (server.js without --relay-runtime): a file of its
// own, as the runtime rotates relay-console.log by rename and a second holder
// would then write into `.1`.
export const RELAY_SUPERVISOR_LOG_FILE = 'relay-supervisor.log';
export const RELAY_CONSOLE_LOG_DISABLE_ENV = 'OAR_NO_CONSOLE_LOG';

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_KEEP = 3;
const LEVELS = Object.freeze(['log', 'info', 'warn', 'error', 'debug']);
// Terminal codes, gone before any matching so none can split a token: every
// CSI (colours, erases, cursor moves), every OSC (a title, a hyperlink) up to
// its BEL or ST, line breaks inside it included, or else to the next ESC or
// the line's end, an escape with intermediate bytes (`ESC ( B`), and ESC with
// `7`, `8` or a printable character no token holds (`ESC =`). Any other ESC
// goes alone and the character after it stays: eating a letter or a digit
// could break a token's prefix. The file is plain text.
const TERMINAL_CODE_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\][^\u0007\u001b\n]*|\u001b[ -/]+[0-~]|\u001b[78!-,/:-@[-^`{-~]|\u001b/g;
// A token in a URL, whatever its value: the page is opened with `?token=`.
const TOKEN_PARAM_PATTERN = /([?&]token=)[^&\s"'<>]+/gi;
// A file capability (`fc1.<session>.<expiry>.<mac>`, file-capability.mjs),
// in a URL as `k=` or anywhere else, and a media tag (`t=` of a media
// address, media-tag.mjs): what opens a file with a browser's cookie.
const FILE_CAPABILITY_PATTERN = /\bfc1(?:\.|%2E)[A-Za-z0-9_-]+(?:\.|%2E)[0-9a-z]+(?:\.|%2E)[A-Za-z0-9_-]+/gi;
const CAPABILITY_PARAM_PATTERN = /([?&]k=)[^&\s"'<>#]+/g;
const MEDIA_TAG_PATTERN = /(\/api\/media\/\d+\/content\?(?:[^\s"'<>#]*&)?t=)[^&\s"'<>#]+/g;
const SECRET_MIN_LENGTH = 6;

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Where the console log goes: the log directory the environment names, else
 * `logs` under a data directory the environment names (a relay with its own
 * data keeps its own log), else `logs` next to the server. `fileName` names
 * another log in that directory (RELAY_SUPERVISOR_LOG_FILE).
 */
export function resolveRelayConsoleLogPath({ env = process.env, serverDir, pathImpl = path, fileName = RELAY_CONSOLE_LOG_FILE } = {}) {
  const logDir = String(env?.COPILOT_WEB_RELAY_LOG_DIR || '').trim();
  const dataDir = String(env?.COPILOT_WEB_RELAY_DATA_DIR || '').trim();
  const dir = logDir
    || (dataDir ? pathImpl.join(dataDir, 'logs') : pathImpl.join(String(serverDir || process.cwd()), 'logs'));
  return pathImpl.join(pathImpl.resolve(dir), fileName);
}

/**
 * Copies what the relay writes to its console into `logPath`. Returns null
 * when it is switched off or the file cannot be opened: a log problem must
 * never stop the relay.
 *
 * `{ logPath, setSecrets(values), rewrap(), write(level, text), uninstall() }`:
 * `setSecrets` names values that are never written (the auth token, once the
 * config is read), or a function that returns them, asked at every write so
 * a token that changes is covered; `rewrap` puts the copy in front again
 * after something else replaced the console's methods.
 */
export function installRelayConsoleLog({
  logPath,
  env = process.env,
  consoleImpl = console,
  processImpl = process,
  fsImpl = fs,
  now = () => new Date(),
  maxBytes = DEFAULT_MAX_BYTES,
  keep = DEFAULT_KEEP,
} = {}) {
  if (String(env?.[RELAY_CONSOLE_LOG_DISABLE_ENV] || '').trim() === '1') return null;
  const target = String(logPath || '').trim();
  if (!target) return null;

  let fd = null;
  let size = 0;
  let secretSource = () => [];
  let secretKey = '';
  let secretPattern = null;

  // Owner-only: the folder 0700, the file 0600 (Linux and macOS). What was
  // tightened is said once the console is copied here.
  const tightened = [];
  function open() {
    fd = openOwnerOnlyLog(target, { fsImpl, platform: processImpl.platform || process.platform, prefix: '[startup]', logger: { log: (line) => tightened.push(line) } });
    try {
      size = Number(fsImpl.fstatSync(fd).size) || 0;
    } catch {
      size = 0;
    }
  }

  function close() {
    if (fd === null) return;
    try { fsImpl.closeSync(fd); } catch {}
    fd = null;
  }

  // relay-console.log → .1 → .2 …; the oldest of `keep` is dropped.
  function rotate() {
    close();
    try {
      for (let index = keep; index >= 1; index -= 1) {
        const from = index === 1 ? target : `${target}.${index - 1}`;
        const to = `${target}.${index}`;
        if (!fsImpl.existsSync(from)) continue;
        try { fsImpl.rmSync(to, { force: true }); } catch {}
        fsImpl.renameSync(from, to);
      }
    } catch {
      // A file that cannot be moved (held open elsewhere) is written on.
    }
    open();
  }

  function currentSecretPattern() {
    let values = [];
    try {
      values = secretSource() || [];
    } catch {}
    const secrets = (Array.isArray(values) ? values : [values])
      .map((value) => String(value ?? '').trim())
      .filter((value) => value.length >= SECRET_MIN_LENGTH);
    const key = secrets.join('\n');
    if (key !== secretKey) {
      secretKey = key;
      secretPattern = secrets.length ? new RegExp(secrets.map(escapeRegExp).join('|'), 'g') : null;
    }
    return secretPattern;
  }

  function scrub(text) {
    // Any prefixed relay credential (owner token, session, sign-in code,
    // agent token, peer key) goes by its shape; older values by name.
    const out = String(text).replace(TERMINAL_CODE_PATTERN, '').replace(TOKEN_PARAM_PATTERN, '$1[token]').replace(RELAY_CREDENTIAL_PATTERN, '[token]')
      .replace(FILE_CAPABILITY_PATTERN, '[capability]').replace(CAPABILITY_PARAM_PATTERN, '$1[capability]').replace(MEDIA_TAG_PATTERN, '$1[tag]');
    const secrets = currentSecretPattern();
    return secrets ? out.replace(secrets, '[token]') : out;
  }

  // Synchronous on purpose: the last lines before an exit are the ones an
  // incident needs.
  function write(level, text) {
    if (fd === null) return;
    try {
      const stamp = now().toISOString();
      const tag = level === 'log' ? '' : `${String(level).toUpperCase()} `;
      const lines = scrub(text).split(/\r?\n/).map((line) => `${stamp} ${tag}${line}\n`).join('');
      if (size > 0 && size + Buffer.byteLength(lines) > maxBytes) rotate();
      if (fd === null) return;
      size += fsImpl.writeSync(fd, lines);
    } catch {
      // A file that stopped taking writes (disk full, handle gone) is given up.
      close();
    }
  }

  try {
    open();
    if (size > maxBytes) rotate();
  } catch {
    close();
    return null;
  }

  const wrapped = new Map();
  function wrap() {
    for (const level of LEVELS) {
      const current = consoleImpl[level];
      if (typeof current !== 'function' || current.relayConsoleLog === true) continue;
      const copy = function relayConsoleCopy(...args) {
        try {
          write(level, format(...args));
        } catch {}
        return current.apply(this, args);
      };
      copy.relayConsoleLog = true;
      copy.inner = current;
      consoleImpl[level] = copy;
      wrapped.set(level, copy);
    }
  }
  wrap();
  for (const line of tightened.splice(0)) consoleImpl.log?.(line);

  // Without a handler Node prints an uncaught error natively, past the console.
  const onUncaught = (error, origin) => {
    write('error', `${origin || 'uncaughtException'}: ${error?.stack || error?.message || error}`);
  };
  processImpl.on?.('uncaughtExceptionMonitor', onUncaught);

  return {
    logPath: target,
    write,
    rewrap: wrap,
    setSecrets(values = []) {
      secretSource = typeof values === 'function' ? values : () => values;
    },
    uninstall() {
      for (const [level, copy] of wrapped) {
        if (consoleImpl[level] === copy) consoleImpl[level] = copy.inner;
      }
      wrapped.clear();
      processImpl.off?.('uncaughtExceptionMonitor', onUncaught);
      close();
    },
  };
}
