/**
 * Pure helpers behind the `oar` command line — everything here is
 * deterministic and unit-testable but the port probes and the relay calls at
 * the end, which take their fetch; the interactive glue stays in bin/oar.js.
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  AGENT_SDK_IDS,
  agentSdkSupport,
  agentSdkFromCheckout,
  checkoutSdkVersion,
  findReadyAgentSdkDir,
  getAgentSdkDescriptor,
  readAgentSdkMarker,
  readAgentSdkPin,
  resolveAgentSdkRoot,
} from './agent-sdk-paths.mjs';
import { CLI_LONG_PROBE_TIMEOUT_MS, isBatchLauncher, quoteForCmd } from './cli-process-runner.mjs';
import { formatMegabytes } from './db-backup-service.mjs';
import { readRelaySecretsFile, relaySecretsPath } from './owner-secret-store.mjs';
import { launcherScriptsMatch } from './windows-autostart-service.mjs';
import { AGENT_TOKEN_KINDS, agentKeyBytes, mintAgentTokenWithKey, mintOwnerToken } from '../../shared/relay-credentials.mjs';

/** A new owner token (`oaro1_…`); only its hash is ever stored. */
export function generateAuthToken() {
  return mintOwnerToken(randomBytes);
}

// `oar url` prints the address without a token link: the owner token is kept
// only as a hash, so there is no token to put in one. Owner decision
// pending; flipping this alone changes nothing until a readable token exists.
export const OAR_URL_TOKEN_LINK = false;

/**
 * The `cli` agent token of the relay whose data folder is `dataDir`, derived
 * from its agent key: what the `oar` CLI calls the relay with (status,
 * queued restarts). '' until the relay has run once. Never the owner token.
 */
export function cliAgentToken({ dataDir, fsImpl = fs } = {}) {
  const read = readRelaySecretsFile(relaySecretsPath(dataDir), { fsImpl });
  const key = agentKeyBytes(read.secrets?.agentKey);
  return key ? mintAgentTokenWithKey(key, { kind: AGENT_TOKEN_KINDS.cli }) : '';
}

/** Whether the relay of `dataDir` has an owner token (only its hash is stored). */
export function ownerTokenState({ dataDir, fsImpl = fs } = {}) {
  const read = readRelaySecretsFile(relaySecretsPath(dataDir), { fsImpl });
  return read.status === 'ok' ? 'set (hashed)' : 'not set yet (the relay makes one at its first start; or: oar setup)';
}

// No authToken: the relay keeps the owner token as a hash in its data folder.
export function buildDefaultConfig({ port = 3333, localhostOnly = true } = {}) {
  return {
    port,
    localhostOnly,
    pollIntervalMs: 3000,
    processingTimeoutMs: 600000,
    conversationSessionMode: 'isolated',
    // No updateCheck key: automatic update checking is opt-in from the web
    // UI (app_settings), never a config default — zero telemetry out of the box.
  };
}

/** First non-internal IPv4 address, for the phone-facing URL when LAN access is on. */
export function primaryLanAddress(interfaces = os.networkInterfaces()) {
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (entry && entry.family === 'IPv4' && !entry.internal) return entry.address;
    }
  }
  return null;
}

/** The relay's address; with a `token` (one just made, shown once) the sign-in link. */
export function relayUrl({ config, lanAddress = null, token = '' } = {}) {
  const host = !config?.localhostOnly && lanAddress ? lanAddress : 'localhost';
  const signIn = String(token || '').trim();
  return `http://${host}:${config?.port || 3333}/${signIn ? `?token=${encodeURIComponent(signIn)}` : ''}`;
}

/**
 * What `oar setup` and `oar url` print about the relay's address. `qrUrl` is
 * set only for an address a phone can reach: the LAN address when LAN access
 * is on, and never one that is internal to WSL. `tunnelUrl` is the address a
 * running relay reports for its tunnel. Only a `token` just made (`oar setup`
 * shows a new one once) goes into the links; no file holds one to read back.
 */
export function describeRelayAddress({ config, lanAddress = null, wslNat = false, tunnelBase = '', token = '' } = {}) {
  const lan = config?.localhostOnly === false;
  const signIn = String(token || '').trim();
  const url = relayUrl({ config: { ...config, localhostOnly: !lan }, lanAddress, token: signIn });
  const lines = [`[oar] Relay URL: ${url}`];
  let qrUrl = null;
  if (!lan) {
    lines.push('[oar] This machine only. For a phone, switch on LAN access (oar setup --lan) or use a tunnel (README: Remote access).');
  } else if (!lanAddress) {
    lines.push('[oar] LAN access is on, but this machine has no network address.');
  } else if (wslNat) {
    lines.push('[oar] That address is internal to WSL; other devices cannot reach it. Ways out: a tunnel (README: Remote access), or WSL\'s mirrored networking (networkingMode=mirrored in .wslconfig).');
  } else {
    qrUrl = url;
  }
  if (!signIn) lines.push('[oar] Sign in with your relay token (keep it in your password manager). Lost it? oar setup --new-token');
  const base = String(tunnelBase || '').trim().replace(/\/+$/, '');
  const tunnelUrl = base ? `${base}/${signIn ? `?token=${encodeURIComponent(signIn)}` : ''}` : null;
  return { url, lines, qrUrl, tunnelUrl };
}

const VALUE_OPTIONS = ['--port', '--migrate-from', '--to', '--autostart', '--reason'];
// The flags of the removed `oar copilot`, which also named it without a command.
const COPILOT_FLAGS = ['--install-extension', '--no-install-extension'];
const COPILOT_REMOVED = 'oar copilot was removed: Copilot runs in the relay\'s web page. Start the relay with: oar start';
const COMMAND_OPTIONS = { '--setup': 'setup', '--start': 'start', '--stop': 'stop', '--status': 'status' };
const CLI_COMMANDS = {
  menu: {},
  start: { flags: ['--force'] },
  stop: { flags: ['--now', '--yes'] },
  restart: { flags: ['--now', '--yes'] },
  status: { flags: ['--json'] },
  url: { flags: ['--sign-in', '--yes', '--json'], values: ['--target'] },
  relays: { flags: ['--json'] },
  open: { flags: ['--sign-in', '--json'], values: ['--target'] },
  doctor: {},
  backup: { values: ['--reason'] },
  help: {},
  version: {},
  setup: { flags: ['--lan', '--local', '--new-token', '--defaults', '--start'], values: ['--port', '--migrate-from', '--autostart'] },
  'agent-token': {},
  service: { words: ['install', 'remove', 'status'], flags: ['--replace'] },
  autostart: { words: ['signin', 'boot', 'off', 'status'], flags: ['--replace', '--json'] },
  uninstall: { flags: ['--purge', '--yes'] },
  update: { flags: ['--beta'], values: ['--to'] },
  'build-native': { flags: ['--force'] },
  sdk: { words: ['install', 'status'], words2: [...AGENT_SDK_IDS], flags: ['--reinstall'] },
};

export function usageText() {
  return [
    'Usage: oar [command] [options]',
    '',
    '  oar                    Menu in a terminal; status and this text elsewhere',
    '  oar start [--force]    Start the relay in the background (--force: also beside an older running relay)',
    '  oar stop [--now [--yes]]',
    '                         Stop the relay (waits for running turns; --now does not, and asks first)',
    '  oar restart [--now [--yes]]',
    '                         Restart the relay (waits for running turns; --now does not, and asks first)',
    '  oar status             Is the relay running, on which port, as a service, which versions;',
    '                         exit 0 running, 3 stopped or not set up, 4 not answering',
    '                         --json: one JSON object (state, url, version, pid, autostart), same exit codes',
    '  oar url [--sign-in | --pair] [--json]',
    '                         Relay URL, with a QR code when a phone can reach it;',
    '                         --sign-in: a link (and QR code) that signs one browser in, once, for 10 minutes',
    '                         (in a terminal only; the other browsers are told); --json: { url, expiresAt }',
    '                         --target add-relay: the link opens Settings → Relays → Add a relay',
    '                         --pair: a link for Add a relay on another relay, one pairing, 10 minutes, read access;',
    '                         a new one replaces the open code, a relay restart voids it',
    '  oar relays [--json]    The paired relays: name, URL, online (no tokens)',
    '  oar open --sign-in [--target add-relay] [--json]',
    '                         Open a one-time sign-in link in this machine\'s browser (never printed);',
    '                         --target add-relay: at Settings → Relays → Add a relay; --json: { opened, expiresAt }',
    '  oar agent-token        Print an agent token for scripts on this host (never the relay token)',
    '  oar setup              Relay token, access, port and autostart; asks, or takes',
    '                         [--port <port>] [--lan | --local] [--new-token] [--autostart signin|boot|off]',
    '                         [--defaults] [--start]',
    '  oar autostart signin | boot | off | status [--replace]',
    '                         Start the relay at sign-in or at boot (Windows: boot asks for an admin once);',
    '                         --replace replaces hand-made entries, keeping a copy;',
    '                         status --json: { mode }',
    '  oar service install | remove | status [--replace]',
    '                         Start the relay at boot and keep it running (Linux: a systemd user service);',
    '                         --replace replaces a hand-made unit, keeping a copy',
    '  oar uninstall [--purge] [--yes]',
    '                         Remove autostart and the package; the data stays (--purge deletes it)',
    '                         --yes: no question (needed without a terminal, for --now too)',
    '  oar doctor             Check the install and the provider CLIs',
    '  oar backup [--reason <text>]',
    '                         A copy of the database into the backup folder (safe while the relay runs)',
    '  oar update [--beta] [--to <version>]',
    '  oar sdk [status]       The agent SDKs the relay installs on demand: folder, versions, state',
    '  oar sdk install claude | cursor | koffi [--reinstall]',
    '                         Install one now, without the relay (koffi: Windows only)',
    '  oar build-native [--force]',
    '                         Build the SQLite binding where no prebuilt one ships (Termux, 32-bit ARM);',
    '                         --force builds where one ships too, which only tests the build tools',
    '  oar help               This text',
    '  oar --version',
  ].join('\n');
}

/**
 * Reads the command line into `{ command, args }`, or `{ error }` for anything
 * `oar` does not know, so nothing starts by accident. The command may follow
 * options (`oar --port 3339 setup`), and `--setup`, `--start`, `--stop` and
 * `--status` name it too. Nothing at all means the menu. The removed `oar
 * copilot`, its flags and a `--` part (which named it without a command) get
 * an error that says so.
 */
export function parseCliArgs(argv = []) {
  const all = (Array.isArray(argv) ? argv : []).map((arg) => String(arg));
  const separator = all.indexOf('--');
  const head = separator === -1 ? all : all.slice(0, separator);
  const forwarded = separator === -1 ? [] : all.slice(separator);
  if (head.includes('--help') || head.includes('-h')) return { command: 'help', args: [] };

  let command = null;
  let args = [];
  for (let index = 0; index < head.length; index += 1) {
    const arg = head[index];
    if (VALUE_OPTIONS.includes(arg)) {
      if (index + 1 >= head.length) return { error: `${arg} needs a value.` };
      args.push(arg, head[index += 1]);
    } else if (arg.startsWith('-') || command) {
      args.push(arg);
    } else {
      command = arg;
    }
  }
  if (!command) {
    const named = args.includes('--setup') ? '--setup' : args.find((arg) => COMMAND_OPTIONS[arg]);
    if (args.includes('--version') || args.includes('-v')) return { command: 'version', args: [] };
    if (named) {
      command = COMMAND_OPTIONS[named];
      args.splice(args.indexOf(named), 1);
    } else if (forwarded.length || args.some((arg) => COPILOT_FLAGS.includes(arg))) {
      return { error: COPILOT_REMOVED };
    } else if (!args.length) {
      command = 'menu';
    } else {
      // An option this command line knows needs its command; any other is unknown.
      const known = [...VALUE_OPTIONS, '--lan', '--local', '--new-token', '--defaults', '--beta'];
      return { error: known.includes(args[0]) ? `${args[0]} needs a command.` : `Unknown option: ${args[0]}` };
    }
  }

  if (command === 'copilot') return { error: COPILOT_REMOVED };
  const spec = Object.hasOwn(CLI_COMMANDS, command) ? CLI_COMMANDS[command] : null;
  if (!spec) return { error: `Unknown command: ${command}` };
  if (forwarded.length) return { error: `oar ${command} takes no "--" part.` };
  let words = 0;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const name = arg.startsWith('--') ? arg.split('=')[0] : arg;
    if (spec.values?.includes(name)) {
      if (arg === name) index += 1;
    } else if (spec.words?.includes(arg) && words === 0) {
      words += 1;
    } else if (spec.words2?.includes(arg) && words === 1) {
      words += 1;
    } else if (!spec.flags?.includes(arg)) {
      return { error: arg.startsWith('-') ? `Unknown option for oar ${command}: ${arg}` : `Unexpected argument: ${arg}` };
    }
  }
  return { command, args };
}

// The first systemd version with RestartSteps= and RestartMaxDelaySec=.
const SYSTEMD_BACKOFF_VERSION = 254;
const UNIT_MARKER = /^# Generated by `oar service install` for (.*)\.$/m;

/** The version `systemctl --version` prints first (`systemd 257 (257.9-1)`), or null. */
export function parseSystemdVersion(text) {
  const version = Number(String(text || '').match(/^systemd (\d+)/m)?.[1]);
  return Number.isInteger(version) && version > 0 ? version : null;
}

/**
 * A systemd *user* unit for the relay server: it runs server.js directly. A
 * global install pins its state paths; a git checkout (`checkout`) runs in
 * the checkout and finds its config, data and logs as `npm start` does.
 * Crashes are restarted with a backoff that never gives up; a systemd older
 * than 254 (or one whose version is unknown) has no backoff, and gets a
 * longer fixed delay instead.
 */
export function buildSystemdUnit({
  nodeBin, packageRoot, configPath, dataDir, logDir, pathEnv = '', checkout = false, systemdVersion = null,
}) {
  // systemd units are Linux-only, so the paths inside the unit are always
  // posix-joined — host-platform path.join would write backslashes when this
  // template is exercised on Windows (tests; the CLI never writes it there).
  const backoff = Number(systemdVersion) >= SYSTEMD_BACKOFF_VERSION;
  return [
    `# Generated by \`oar service install\` for ${packageRoot}.`,
    '# OAR rewrites this file; put settings of your own in oar.service.d/*.conf next to it.',
    '[Unit]',
    'Description=OAR — Open Agent Relay',
    'After=network-online.target',
    'StartLimitIntervalSec=0',
    '',
    '[Service]',
    `ExecStart=${systemdExecWord(nodeBin)} ${systemdExecWord(path.posix.join(packageRoot, 'server', 'server.js'))}`,
    ...(checkout
      ? [`WorkingDirectory=${String(packageRoot).replace(/%/g, '%%')}`]
      : [
        systemdEnvironmentLine('COPILOT_WEB_RELAY_CONFIG', configPath),
        systemdEnvironmentLine('COPILOT_WEB_RELAY_DATA_DIR', dataDir),
        systemdEnvironmentLine('COPILOT_WEB_RELAY_LOG_DIR', logDir),
      ]),
    // A user service starts with systemd's bare PATH: without this line the
    // relay's sessions find neither the provider CLIs in ~/.local/bin nor, on
    // an install with a private Node, `node` and `npm` themselves.
    ...(pathEnv ? [`Environment="PATH=${escapeSystemdValue(pathEnv)}"`] : []),
    // The supervisor alone gets the SIGTERM of a stop, and stops its runtime
    // itself; whatever is left then gets SIGKILL. Session workers run in
    // scopes of their own and are not part of the unit.
    'KillMode=mixed',
    'Restart=on-failure',
    // 78 (RELAY_STOP_EXIT_CODE): the relay stopped on purpose, its database
    // or data folder needs a decision, or its data volume cannot take
    // writes; restarting it cannot help.
    '# 78: stopped on purpose (database or data folder needs a decision, or its data volume cannot take writes).',
    'RestartPreventExitStatus=78',
    ...(backoff ? ['RestartSec=2', 'RestartSteps=8', 'RestartMaxDelaySec=300'] : ['RestartSec=10']),
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

/**
 * The unit 0.9.19 wrote, frozen: a unit with this text is OAR's own, of an
 * earlier version (classifySystemdUnit). Never change it.
 */
export function buildSystemdUnit0919({ nodeBin, packageRoot, configPath, dataDir, logDir, pathEnv = '' }) {
  return [
    '[Unit]',
    'Description=OAR — Open Agent Relay',
    'After=network-online.target',
    '',
    '[Service]',
    `ExecStart=${nodeBin} ${path.posix.join(packageRoot, 'server', 'server.js')}`,
    `Environment=COPILOT_WEB_RELAY_CONFIG=${configPath}`,
    `Environment=COPILOT_WEB_RELAY_DATA_DIR=${dataDir}`,
    `Environment=COPILOT_WEB_RELAY_LOG_DIR=${logDir}`,
    // A user service starts with systemd's bare PATH: without this line the
    // relay's sessions find neither the provider CLIs in ~/.local/bin nor, on
    // an install with a private Node, `node` and `npm` themselves.
    ...(pathEnv ? [`Environment="PATH=${escapeSystemdValue(pathEnv)}"`] : []),
    'Restart=on-failure',
    // 78 (RELAY_STOP_EXIT_CODE): the relay stopped on purpose, its database
    // or data folder needs a decision, or its data volume cannot take
    // writes; restarting it cannot help.
    'RestartPreventExitStatus=78',
    'RestartSec=5',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

// Inside a quoted systemd assignment a backslash and a quote need escaping,
// and `%` opens a specifier.
function escapeSystemdValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
}

// Characters that end or change a word of an unquoted systemd value.
const SYSTEMD_NEEDS_QUOTES = /[\s"'\\]/;

// One word of ExecStart=: quoted when it has to be; `%` and `$` (a specifier,
// a variable) are doubled either way.
function systemdExecWord(value) {
  const text = String(value).replace(/\$/g, '$$$$');
  return SYSTEMD_NEEDS_QUOTES.test(text) ? `"${escapeSystemdValue(text)}"` : text.replace(/%/g, '%%');
}

// `Environment=KEY=value`, quoted only when the value has to be: a path
// without a space is written as 0.9.19 wrote it.
function systemdEnvironmentLine(name, value) {
  const text = String(value);
  return SYSTEMD_NEEDS_QUOTES.test(text)
    ? `Environment="${name}=${escapeSystemdValue(text)}"`
    : `Environment=${name}=${text.replace(/%/g, '%%')}`;
}

// The first word of a unit's ExecStart= line: `written` as it stands, `value`
// unquoted and unescaped as systemdExecWord wrote it.
function readExecStartNode(text) {
  const line = String(text || '').match(/^ExecStart=(.*)$/m)?.[1] || '';
  if (line.startsWith('"')) {
    const written = line.match(/^"((?:[^"\\]|\\.)*)"/)?.[0] || '';
    const value = written.slice(1, -1).replace(/\\(.)/g, '$1').replace(/%%/g, '%').replace(/\$\$/g, '$');
    return { written, value };
  }
  const written = line.split(' ')[0];
  return { written, value: written.replace(/%%/g, '%').replace(/\$\$/g, '$') };
}

// The words of a unit's ExecStart= line, unquoted and unescaped.
function readExecStartWords(text) {
  const line = String(text || '').match(/^ExecStart=(.*)$/m)?.[1] || '';
  const words = [];
  for (const match of line.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)) {
    const word = match[1] !== undefined ? match[1].replace(/\\(.)/g, '$1') : match[2];
    words.push(word.replace(/%%/g, '%').replace(/\$\$/g, '$'));
  }
  return words;
}

/**
 * Whether a unit without OAR's marker runs the relay of the checkout at
 * `root`: its ExecStart names `<root>/server/server.js`. A unit that only
 * runs in `<root>` (WorkingDirectory) does not count: it may start anything
 * there. A hand-made unit of another install is not a checkout's service.
 */
export function systemdUnitRunsCheckout(text, root) {
  const resolve = (value) => path.posix.resolve(String(value));
  const server = path.posix.join(resolve(root), 'server', 'server.js');
  return readExecStartWords(text).some((word) => word.startsWith('/') && resolve(word) === server);
}

/** The install a unit's marker names, or ''. */
export function systemdUnitMarkerRoot(text) {
  return String(text || '').match(UNIT_MARKER)?.[1] || '';
}

/**
 * Whose a unit is, for this install (`{ nodeBin, packageRoot, configPath,
 * dataDir, logDir, checkout }`): 'generated' (the text this version writes for
 * it, with the Node of its own ExecStart and for either systemd variant),
 * 'generated-earlier' (the text 0.9.19 wrote for it), 'other-install' (OAR's
 * marker for another install path), or 'hand-made' (anything else, a
 * generated unit edited by hand too). The PATH line does not count: it is the
 * PATH of the shell that ran the install.
 */
export function classifySystemdUnit({ text, install }) {
  const strip = (unit) => String(unit).replace(/\r\n/g, '\n').split('\n')
    .filter((line) => !line.startsWith('Environment="PATH=')).join('\n').trim();
  const given = strip(text);
  const node = readExecStartNode(text);
  const args = { ...install, nodeBin: node.value || install.nodeBin };
  if ([null, SYSTEMD_BACKOFF_VERSION].some((systemdVersion) => strip(buildSystemdUnit({ ...args, systemdVersion })) === given)) {
    return 'generated';
  }
  if (!install.checkout && strip(buildSystemdUnit0919({ ...install, nodeBin: node.written || install.nodeBin })) === given) {
    return 'generated-earlier';
  }
  const root = systemdUnitMarkerRoot(text);
  if (root && path.posix.resolve(root) !== path.posix.resolve(String(install.packageRoot))) return 'other-install';
  return 'hand-made';
}

/** The drop-ins next to the unit (`oar.service.d/*.conf`), sorted; OAR never writes or deletes them. */
export function listSystemdDropIns(homeDir, { fsImpl = fs } = {}) {
  const dir = path.join(homeDir, '.config', 'systemd', 'user', 'oar.service.d');
  try {
    return fsImpl.readdirSync(dir).filter((name) => name.endsWith('.conf')).sort().map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

/**
 * The PATH a relay service gets: the PATH `oar setup` ran with (the user's
 * shell, so their tools), with two directories added when they are not on it:
 * `~/.local/bin`, where the provider CLIs install themselves and which a
 * shell only picks up once it exists, and the directory of the Node that runs
 * the relay.
 */
export function buildServicePath({ nodeBin, envPath = '', homeDir = '' } = {}) {
  const entries = String(envPath || '').split(':').filter(Boolean);
  const localBin = homeDir ? path.posix.join(String(homeDir), '.local', 'bin') : '';
  if (localBin && !entries.includes(localBin)) entries.unshift(localBin);
  const nodeDir = nodeBin ? path.posix.dirname(String(nodeBin)) : '';
  if (nodeDir && !entries.includes(nodeDir)) entries.push(nodeDir);
  return entries.join(':');
}

/**
 * The dependencies whose install scripts OAR needs (they fetch or build a
 * native binary): none, and it has to stay none. The self-update installs
 * with `--ignore-scripts` (selfUpdateInstallArgs), as npm 12 would skip them
 * anyway, so a shipped dependency that gains an install script would install
 * without what that script makes and only fail at runtime.
 * `npm-install-scripts.test.mjs` holds this list to the lockfile and to empty.
 * better-sqlite3 13 has no install script (where it ships no binary, OAR
 * builds it: native-addon-build-service.mjs), and koffi, whose script the
 * list held, is installed on demand on Windows (agent-sdk-store.mjs).
 */
export const NPM_INSTALL_SCRIPT_PACKAGES = Object.freeze([]);

/**
 * The args of the self-update's `npm install -g` (the Update button and
 * `oar update`). `--ignore-scripts`: no dependency of OAR needs one (see
 * NPM_INSTALL_SCRIPT_PACKAGES), and a newly compromised dependency would
 * otherwise run its code during the install, as the user the relay runs as.
 */
export function selfUpdateInstallArgs({ prefixArgs = [] } = {}, spec) {
  return ['install', '-g', '--ignore-scripts', ...prefixArgs, String(spec)];
}

/**
 * How to run `npm install -g` so the update lands in the install that is
 * running. Away from Windows: the npm that belongs to this Node (a relay
 * service or a private Node has no `npm` on PATH, and a version manager may
 * put another Node's there), this Node first on the child's PATH because npm
 * is a `node` script, and the prefix this package sits in, so an install made
 * with `--prefix` is updated in place.
 *
 * On Windows: this Node itself with the npm-cli.js that ships beside it
 * (`leadArgs`), so npm runs with no shell. Only where that file is missing,
 * npm.cmd by its full path: beside this Node, else the first one in an
 * absolute PATH folder. Never the bare name `npm.cmd`: cmd.exe, finding a
 * quoted batch name by a PATH search, sets its `%~dp0` to the working
 * directory, and the npm.cmd Node ships finds npm's JS through `%~dp0`.
 * Spawn the result with npmSpawnSpec.
 */
export function resolveNpmInvocation({
  execPath = process.execPath,
  packageRoot = '',
  platform = process.platform,
  env = process.env,
  existsImpl = fs.existsSync,
} = {}) {
  if (platform === 'win32') return resolveWindowsNpm({ execPath, env, existsImpl });
  const nodeDir = path.posix.dirname(String(execPath || ''));
  const beside = path.posix.join(nodeDir, 'npm');
  const command = nodeDir && existsImpl(beside) ? beside : 'npm';
  const envPath = String(env?.PATH || '');
  const childPath = envPath.split(':')[0] === nodeDir ? envPath : [nodeDir, envPath].filter(Boolean).join(':');
  const suffix = '/lib/node_modules/@oar-sh/oar';
  const root = String(packageRoot || '').replace(/\/+$/, '');
  const prefixArgs = root.endsWith(suffix) && root.length > suffix.length
    ? ['--prefix', root.slice(0, -suffix.length)]
    : [];
  return { command, leadArgs: [], prefixArgs, env: { ...env, PATH: childPath } };
}

function resolveWindowsNpm({ execPath, env, existsImpl }) {
  const exists = (file) => { try { return !!existsImpl(file); } catch { return false; } };
  const nodeDir = path.win32.dirname(String(execPath || ''));
  const absoluteNode = path.win32.isAbsolute(String(execPath || ''));
  const cli = path.win32.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (absoluteNode && exists(cli)) return { command: String(execPath), leadArgs: [cli], prefixArgs: [], env: { ...env } };
  const beside = path.win32.join(nodeDir, 'npm.cmd');
  if (absoluteNode && exists(beside)) return { command: beside, leadArgs: [], prefixArgs: [], env: { ...env } };
  const pathValue = String(Object.entries(env || {}).find(([key]) => key.toUpperCase() === 'PATH')?.[1] || '');
  for (const dir of pathValue.split(';')) {
    const folder = dir.trim().replace(/^"(.*)"$/, '$1');
    if (!folder || !path.win32.isAbsolute(folder)) continue;
    const candidate = path.win32.join(folder, 'npm.cmd');
    if (exists(candidate)) return { command: candidate, leadArgs: [], prefixArgs: [], env: { ...env } };
  }
  // Nothing found: still the full path beside this Node (or nothing at all),
  // so the spawn fails plainly instead of cmd.exe picking an npm.cmd by name.
  return { command: absoluteNode ? beside : '', leadArgs: [], prefixArgs: [], env: { ...env } };
}

/**
 * How to spawn npm with `npmArgs` (the subcommand and its options): the
 * invocation's command and lead args first. A batch file (npm.cmd) runs
 * through cmd.exe as one line with every token quoted, since Node no longer
 * starts a .cmd without a shell; every token is our own path or a fixed npm
 * argument, never request input. Anything else runs with no shell.
 * @returns {{ command: string, args: string[], shell: boolean }}
 */
export function npmSpawnSpec(npm, npmArgs = [], { platform = process.platform } = {}) {
  const command = String(npm?.command || '');
  const argv = [...(Array.isArray(npm?.leadArgs) ? npm.leadArgs : []), ...npmArgs].map(String);
  if (isBatchLauncher(command, platform)) {
    return { command: [command, ...argv].map(quoteForCmd).join(' '), args: [], shell: true };
  }
  return { command, args: argv, shell: false };
}

/** How long `oar doctor` gives a provider CLI's `--version`. */
export const DOCTOR_PROBE_TIMEOUT_MS = 5_000;

/**
 * Provider CLIs `oar doctor` probes, with the args that answer fast. Cursor is
 * deliberately absent: the relay drives it through the Cursor SDK it installs
 * on demand (the agent SDK block of the report) and never invokes a
 * cursor-agent binary. Copilot gets longer, as in the relay's CLI status: its
 * first run after an install or an update unpacks its package first.
 */
export const DOCTOR_PROBES = Object.freeze([
  { id: 'copilot', binary: 'copilot', args: ['--version'], timeoutMs: CLI_LONG_PROBE_TIMEOUT_MS },
  { id: 'claude', binary: 'claude', args: ['--version'] },
  { id: 'grok', binary: 'grok', args: ['--version'] },
]);


function doctorAge(at, now) {
  const ms = now - Date.parse(String(at || ''));
  if (!Number.isFinite(ms)) return 'unknown age';
  const hours = Math.floor(ms / 3_600_000);
  return hours < 1 ? 'less than an hour ago' : (hours < 48 ? `${hours} h ago` : `${Math.floor(hours / 24)} days ago`);
}

// The backup lines of `oar doctor` (db-backup-service.mjs describeBackups).
function renderBackupLines(backups, now) {
  const pad = '                  ';
  const lines = [`  backups       : ${backups.dir || '(no folder)'}${backups.problem ? `  (${backups.problem})` : ''}`];
  lines.push(`${pad}at start: ${backups.enabled ? 'on' : 'off (dbBackups.enabled is false)'}, keep ${backups.keep}`);
  for (const warning of backups.warnings || []) lines.push(`${pad}warning: ${warning}`);
  const last = backups.lastResult;
  if (last) {
    const what = last.status === 'written' ? `written ${last.file} (${formatMegabytes(last.bytes)})` : `${last.status}: ${last.reason || ''}`;
    lines.push(`${pad}last: ${what}, ${doctorAge(last.at, now)}`);
  }
  if (backups.own?.length) {
    lines.push(`${pad}this relay's (${backups.own.length} of ${backups.keep}):`);
    for (const entry of backups.own) lines.push(`${pad}  ${entry.file}  ${formatMegabytes(entry.bytes)}, ${doctorAge(entry.at, now)}`);
  } else {
    lines.push(`${pad}this relay's: none yet`);
  }
  if (backups.changed?.length) {
    lines.push(`${pad}changed since written, not rotated:`);
    for (const entry of backups.changed) lines.push(`${pad}  ${entry.file}  ${formatMegabytes(entry.bytes)}`);
  }
  if (backups.others?.length) {
    lines.push(`${pad}other files here (not rotated):`);
    for (const entry of backups.others) lines.push(`${pad}  ${entry.name}${entry.folder ? '/' : ''}  ${formatMegabytes(entry.bytes)}`);
  }
  return lines;
}

/**
 * The agent SDKs as `oar doctor` and `oar sdk` show them, read from the disk
 * alone (no lock, no spawn): the folder, and per SDK the pinned version, an
 * installed one and its state. The root package names no SDK: a checkout
 * runs a copy someone installed into its node_modules by hand, else the
 * store like an install.
 */
export function describeAgentSdks({ env = process.env, platform = process.platform, packageRoot } = {}) {
  const at = packageRoot ? { packageRoot } : {};
  // A checkout takes each SDK from its node_modules while it is installed there.
  const fromCheckout = AGENT_SDK_IDS.every((id) => agentSdkFromCheckout(id, { env, ...at }) || getAgentSdkDescriptor(id).platforms?.includes(platform) === false);
  const root = resolveAgentSdkRoot({ env, platform });
  const rows = [];
  for (const id of AGENT_SDK_IDS) {
    const descriptor = getAgentSdkDescriptor(id);
    let pin = null;
    try { pin = readAgentSdkPin(id); } catch {}
    if (!pin) {
      rows.push({ id, label: descriptor.label, pinned: null, installed: null, state: 'pins missing from the package' });
      continue;
    }
    const support = agentSdkSupport(pin);
    if (descriptor.platforms && !descriptor.platforms.includes(platform)) continue;
    if (agentSdkFromCheckout(id, { env, ...at })) {
      const installed = checkoutSdkVersion(id, at);
      rows.push({ id, label: descriptor.label, pinned: pin.version, installed, checkout: true, state: `from the checkout's node_modules (${installed || 'unknown version'}, pin ${pin.version})` });
      continue;
    }
    const ready = findReadyAgentSdkDir(id, { env, platform, root });
    const older = ready ? null : findReadyAgentSdkDir(id, { env, platform, root, anyVersion: true });
    const olderVersion = older ? readAgentSdkMarker(older)?.version || null : null;
    const state = support === 'no'
      ? 'not available on this platform'
      : ready ? `ready${support === 'cli' ? " (runs the host's Claude Code CLI)" : ''}`
        : olderVersion ? `${olderVersion} installed; the relay installs ${pin.version} at its next start or first chat`
          : 'not installed (installs on first setup or first chat)';
    rows.push({ id, label: descriptor.label, pinned: pin.version, installed: ready ? pin.version : olderVersion, state, dir: ready || older || null });
  }
  return { fromCheckout, root, rows };
}

export function renderAgentSdkLines(agentSdks) {
  if (!agentSdks) return [];
  const lines = [`  agent SDKs    : ${agentSdks.fromCheckout ? "from the checkout's node_modules (OAR_AGENT_SDK_SOURCE=store uses the store)" : agentSdks.root}`];
  for (const row of agentSdks.rows) lines.push(`    ${row.id.padEnd(14)}: ${row.pinned && !row.checkout ? `${row.pinned} ` : ''}${row.state}`);
  return lines;
}

export function renderDoctorReport({
  version,
  nodeVersion,
  platform,
  layout,
  configPath,
  config,
  dbPath,
  dbSizeBytes,
  databaseNotes = [],
  backups = null,
  now = Date.now(),
  probes = [],
  warnings = [],
  tunnel = '',
  agentSdks = null,
  // ownerTokenState(): the owner token is stored as a hash, never shown.
  ownerToken = '',
}) {
  const yesNo = (v) => (v ? 'yes' : 'no');
  const lines = [
    `OAR ${version}`,
    `  node          : ${nodeVersion} (${platform})`,
    `  mode          : ${layout?.checkout ? 'git checkout' : 'global install'}`,
    `  state root    : ${layout?.checkout ? '(repo-local server/)' : layout?.root}`,
    `  config        : ${configPath}${config ? '' : '  (missing — run: oar setup)'}`,
  ];
  if (config) {
    lines.push(`  port          : ${config.port ?? 3333} (localhostOnly: ${yesNo(config.localhostOnly !== false)})`);
    lines.push(`  owner token   : ${ownerToken || 'set (hashed)'}`);
    // `tunnel` is the caller's finding (describeConfiguredTunnel: is the tunnel
    // on, and is there a cloudflared to run it); without one, the config's word.
    const tunnelConfig = config.cloudflaredTunnel || {};
    const configured = tunnelConfig.enabled === true || tunnelConfig.mode === 'managed' ? 'managed' : 'disabled';
    lines.push(`  tunnel        : ${tunnel || configured}`);
  }
  lines.push(`  database      : ${dbSizeBytes !== null ? `${dbPath} (${(dbSizeBytes / 1048576).toFixed(1)} MB)` : `${dbPath} (not created yet)`}`);
  for (const note of databaseNotes) lines.push(`                  ${note}`);
  if (backups) lines.push(...renderBackupLines(backups, now));
  lines.push('  provider CLIs :');
  // Every provider is optional: a CLI that is not there is said so, not as a
  // fault (the exit code never depended on it).
  for (const probe of probes) {
    lines.push(`    ${probe.id.padEnd(14)}: ${probe.ok ? probe.version || 'installed' : 'not installed (optional)'}`);
  }
  lines.push(...renderAgentSdkLines(agentSdks));
  for (const warning of warnings) lines.push(`  warning       : ${warning}`);
  return lines.join('\n');
}

// ─── The Copilot CLI wrapper of earlier versions ─────────────────────────────

/**
 * Where `oar copilot` of earlier versions wrote a user-global Copilot CLI
 * extension that loads the relay's extension: under COPILOT_CONFIG_HOME, else
 * `.copilot` in the home folder (on Windows USERPROFILE's).
 */
export function copilotWrapperPath({ env = process.env, platform = process.platform, homeDir = os.homedir() } = {}) {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const override = String(env.COPILOT_CONFIG_HOME || '').trim();
  const profile = platform === 'win32' ? String(env.USERPROFILE || '').trim() : '';
  const copilotHome = override || pathImpl.join(profile || homeDir, '.copilot');
  return pathImpl.join(copilotHome, 'extensions', 'web-relay', 'extension.mjs');
}

/**
 * The wrapper as earlier versions generated it for the install at
 * `packageRoot`, and as it read before the rename (copilot-remote). A frozen
 * copy: nothing writes it any more; it only tells a generated wrapper from a
 * file a person wrote.
 */
export function generatedCopilotWrapperSources(packageRoot, { platform = process.platform } = {}) {
  const windows = platform === 'win32';
  const pathImpl = windows ? path.win32 : path.posix;
  const root = pathImpl.resolve(String(packageRoot || ''));
  const entryUrl = pathToFileURL(pathImpl.join(root, '.github', 'extensions', 'web-relay', 'extension.mjs'), { windows }).href;
  const current = [
    '// Auto-generated by oar to provide a stable user-global extension entrypoint.',
    '// Do not edit manually; regenerate via `oar --install-extension`.',
    '',
    'import path from "path";',
    '',
    `const PACKAGE_ROOT = ${JSON.stringify(root)};`,
    'const cwd = path.resolve(process.cwd());',
    'const normalizedPackageRoot = path.resolve(PACKAGE_ROOT);',
    'const runningInsidePackage = cwd === normalizedPackageRoot || cwd.startsWith(`${normalizedPackageRoot}${path.sep}`);',
    'const forceGlobalExtension = process.env.COPILOT_WEB_RELAY_FORCE_GLOBAL_EXTENSION === "true";',
    '',
    '// Avoid double-loading when the project-local extension is already discoverable from the repo itself.',
    'if (!runningInsidePackage || forceGlobalExtension) {',
    `  await import(${JSON.stringify(entryUrl)});`,
    '}',
    '',
  ].join('\n');
  const earlier = current
    .replace('Auto-generated by oar ', 'Auto-generated by copilot-remote ')
    .replace('`oar --install-extension`', '`copilot-remote --install-extension`');
  return [current, earlier];
}

/** Whether `source` is the wrapper earlier versions generated for the install at `packageRoot`. */
export function copilotWrapperIsGenerated(source, packageRoot, { platform = process.platform } = {}) {
  return generatedCopilotWrapperSources(packageRoot, { platform }).some((generated) => launcherScriptsMatch(source, generated));
}

/** The install a wrapper names in its PACKAGE_ROOT line, or ''. */
function copilotWrapperPackageRoot(source) {
  const quoted = String(source || '').match(/^const PACKAGE_ROOT = (".*");\r?$/m)?.[1];
  try { return quoted ? String(JSON.parse(quoted)) : ''; } catch { return ''; }
}

/**
 * Removes the wrapper earlier versions generated once the extension it loads
 * is gone: from then on it fails on every start of the Copilot CLI. A file
 * that is not one of the generated forms (one a person wrote or edited) stays,
 * and so does a wrapper whose extension is still there (an install of an
 * earlier version). Returns `{ status, path }`: status 'absent' (no wrapper),
 * 'removed', 'foreign' (not generated), 'in-use' (its extension is there) or
 * 'failed' (with `error`).
 */
export function removeGeneratedCopilotWrapper({
  env = process.env, platform = process.platform, homeDir = os.homedir(), fsImpl = fs,
} = {}) {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const wrapper = copilotWrapperPath({ env, platform, homeDir });
  let source;
  try {
    source = fsImpl.readFileSync(wrapper, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { status: 'absent', path: wrapper };
    return { status: 'failed', path: wrapper, error };
  }
  const root = copilotWrapperPackageRoot(source);
  if (!root || !copilotWrapperIsGenerated(source, root, { platform })) return { status: 'foreign', path: wrapper };
  if (fsImpl.existsSync(pathImpl.join(root, '.github', 'extensions', 'web-relay', 'extension.mjs'))) {
    return { status: 'in-use', path: wrapper };
  }
  try {
    fsImpl.rmSync(wrapper, { force: true });
  } catch (error) {
    return { status: 'failed', path: wrapper, error };
  }
  // The folder too, when nothing else is in it.
  try { fsImpl.rmdirSync(pathImpl.dirname(wrapper)); } catch {}
  return { status: 'removed', path: wrapper };
}

// ─── The relay's port and status call (not pure: sockets and fetch) ─────────

// `token` may be a function: a relay that starts for the first time makes
// the agent key the token is derived from.
export async function waitForRelay({ statusUrl, token, fetchImpl = globalThis.fetch, deadlineMs = 20_000, stillStarting = () => true } = {}) {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    try {
      const value = typeof token === 'function' ? token() : token;
      const res = await fetchImpl(statusUrl, { headers: { Authorization: `Bearer ${value}` } });
      if (res && res.ok) return true;
    } catch {
      // retry
    }
    if (Date.now() >= deadline || !stillStarting()) return false;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

/**
 * What answers on the relay's port: 'oar' (this relay: its status call accepts
 * the configured token and has the relay's shape; `status` is its answer),
 * 'taken' (something else answers, or holds the port without answering), or
 * 'none'.
 */
export async function readRelayStatus({ statusUrl, token = '', fetchImpl = globalThis.fetch, timeoutMs = 2500 } = {}) {
  if (typeof fetchImpl !== 'function' || !statusUrl) return { answer: 'none', status: null };
  try {
    const response = await fetchImpl(statusUrl, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response) return { answer: 'none', status: null };
    if (!response.ok) return { answer: 'taken', status: null };
    const body = await Promise.resolve(response.json?.()).catch(() => null);
    return body && typeof body === 'object' && 'cliOnline' in body
      ? { answer: 'oar', status: body }
      : { answer: 'taken', status: null };
  } catch (error) {
    // A port that accepts the connection and then stays silent is held too
    // (`silent`: by a relay that is not answering yet, if it holds the lock).
    const silent = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return silent ? { answer: 'taken', status: null, silent: true } : { answer: 'none', status: null };
  }
}

function canBind(port, host) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', (error) => {
      // A host this machine does not have (no IPv6) says nothing about the port.
      resolve(error?.code === 'EADDRNOTAVAIL' || error?.code === 'EAFNOSUPPORT');
    });
    probe.once('listening', () => probe.close(() => resolve(true)));
    if (host) probe.listen(port, host);
    else probe.listen(port);
  });
}

function acceptsConnection(port, host, timeoutMs = 400) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    let settled = false;
    const finish = (accepted) => {
      if (settled) return;
      settled = true;
      // An accepted connection is closed politely: destroying it reaches the
      // listener as a reset, which a program without an error handler on its
      // sockets would take as a fault.
      if (accepted) socket.end();
      else socket.destroy();
      resolve(accepted);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.on('error', () => finish(false));
  });
}

/**
 * A port is free when nothing accepts a connection on it and it can be bound
 * on the loopback addresses and on all interfaces. One wildcard bind is not
 * enough: Windows allows it beside a listener on 127.0.0.1 alone.
 */
export async function isPortFree(port) {
  for (const host of ['127.0.0.1', '::1']) {
    if (await acceptsConnection(port, host)) return false;
  }
  for (const host of ['127.0.0.1', '::1', '']) {
    if (!(await canBind(port, host))) return false;
  }
  return true;
}

/** The first free port from `start` on, so a fresh config does not name a port something else holds. */
export async function findFreePort(start = 3333, { attempts = 20, isPortFreeImpl = isPortFree } = {}) {
  for (let port = start; port < start + attempts && port <= 65535; port += 1) {
    if (await isPortFreeImpl(port)) return port;
  }
  return start;
}


// ─── --json (`oar status`, `url`, `autostart status`, `relays`) ──────────────

/**
 * With `--json` in `ctx.argv` the command prints one JSON object on stdout
 * and nothing else, for a program that reads it (a tray): `ctx.logger` is
 * swapped for one that drops the lines it would print and keeps its error
 * lines on stderr. Null without `--json`. No answer carries a token.
 */
export function jsonOutput(ctx) {
  if (!ctx.argv.includes('--json')) return null;
  const out = ctx.logger;
  ctx.logger = { log() {}, warn() {}, error: (...lines) => out.error?.(...lines) };
  return { print: (value) => out.log(JSON.stringify(value)) };
}

// `oar status --json`'s `state` for the status's `relay`.
export const JSON_RELAY_STATE = Object.freeze({
  running: 'running',
  stopped: 'stopped',
  taken: 'port_taken',
  unconfigured: 'not_set_up',
  'not answering': 'not_answering',
});

// `oar relays`' error lines: the relay's state, or the list's refusal.
export const RELAY_DOWN_LINES = Object.freeze({
  not_set_up: '[oar] Not set up yet — run: oar setup',
  port_taken: '[oar] The relay\'s port is in use by another program, or by a relay with another token.',
  not_answering: '[oar] The relay process does not answer yet; see: oar status',
  stopped: '[oar] The relay is not running. Start it with: oar start',
  refused: '[oar] This relay does not list its paired relays for the oar command (an older version, or a proxy in between); see Settings → Relays.',
  'no-answer': '[oar] The relay did not list its paired relays: no answer.',
});

/** Linux autostart (the systemd user service): at boot with lingering, else at login. */
export function linuxAutostartMode(serviceState, linger) {
  if (!['active', 'installed'].includes(serviceState)) return 'off';
  return linger === 'yes' ? 'boot' : 'signin';
}

/**
 * The paired relays from the running relay (GET
 * /api/remote-relays/local-list), field by field whatever else the answer
 * holds: `{ relays }`, or `{ error: 'refused' | 'no-answer' }`.
 */
export async function fetchPairedRelays({ port, token, fetchImpl = globalThis.fetch } = {}) {
  let response = null;
  try {
    response = await fetchImpl(`http://localhost:${port}/api/remote-relays/local-list`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    response = null;
  }
  const answer = response?.ok ? await Promise.resolve(response.json?.()).catch(() => null) : null;
  if (!Array.isArray(answer?.relays)) return { error: response?.status === 403 || response?.status === 404 ? 'refused' : 'no-answer' };
  return {
    relays: answer.relays.map((entry) => ({
      name: String(entry?.name ?? ''),
      url: String(entry?.url ?? ''),
      online: entry?.online === true,
      lastSeenAt: typeof entry?.lastSeenAt === 'string' ? entry.lastSeenAt : null,
    })),
  };
}

/**
 * `oar url --json`'s `tunnelUrl`: the tunnel's base address alone, without
 * credentials, query or fragment (no token or sign-in code); null for none.
 */
export function plainTunnelBase(address) {
  try {
    const url = new URL(String(address || ''));
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

/**
 * A single-use sign-in code from the running relay (POST
 * /api/auth/signin-codes/terminal, the cli agent token over loopback, 3 per
 * 10 minutes): `{ signInCode, expiresAt }`, or `{ reason, line }` with the
 * error line to print.
 */
export async function requestSignInCode({ port, token, fetchImpl = globalThis.fetch } = {}) {
  const { response, answer } = await requestTerminalCode({ port, token, fetchImpl, path: '/api/auth/signin-codes/terminal' });
  if (response?.ok && answer?.code) return { signInCode: String(answer.code), expiresAt: typeof answer.expiresAt === 'string' ? answer.expiresAt : null };
  return terminalCodeRefusal(response, answer, 'sign-in link', 'use Settings → Security → Sign in another device');
}

/** `{ reason, line }` for a terminal code route that made no `what`. */
function terminalCodeRefusal(response, answer, what, elsewhere) {
  const status = response?.status;
  const wait = Number(answer?.retryAfterSeconds) > 0 ? `; try again in ${Math.ceil(Number(answer.retryAfterSeconds) / 60)} min` : '';
  const why = status === 429 ? `at most 3 ${what}s in 10 minutes${wait}`
    : status === 403 || status === 404 ? `this relay does not make ${what}s for the oar command (an older version, or a proxy in between); ${elsewhere}`
      : 'no answer';
  return { reason: status === 429 ? 'rate-limited' : 'refused', line: `[oar] The relay made no ${what}: ${why}.` };
}

/**
 * One of the routes that give the oar command a single-use code (the cli
 * agent token over loopback, POST `path`): `{ response, answer }`, both null
 * when the relay did not answer.
 */
export async function requestTerminalCode({ port, token, fetchImpl = globalThis.fetch, path } = {}) {
  let response = null;
  try {
    response = await fetchImpl(`http://localhost:${port}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: '{}',
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    response = null;
  }
  const answer = response ? await Promise.resolve(response.json?.()).catch(() => null) : null;
  return { response, answer };
}

/**
 * A relay pairing code from the running relay (POST
 * /api/remote-relays/pair-codes/terminal, 3 per 10 minutes): `{ pairUrl,
 * expiresAt }`, the relay's address with the code, or `{ reason, line }`.
 */
export async function requestPairCode({ port, token, fetchImpl = globalThis.fetch } = {}) {
  const { response, answer } = await requestTerminalCode({ port, token, fetchImpl, path: '/api/remote-relays/pair-codes/terminal' });
  if (response?.ok && typeof answer?.url === 'string' && answer.url) return { pairUrl: answer.url, expiresAt: typeof answer.expiresAt === 'string' ? answer.expiresAt : null };
  if (response?.status === 409 && answer?.code === 'no-address') {
    return { reason: 'no-address', line: '[oar] The relay has no address another relay reaches; no pairing link. Set its public URL in Settings → Relays, or start a tunnel.' };
  }
  return terminalCodeRefusal(response, answer, 'pairing link', 'pair by hand with the relay token');
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * `oar open --sign-in`'s link: this machine's loopback address of the relay
 * on `port`, never the LAN or a tunnel; null when it is not one.
 */
export function loopbackSignInLink(port, signInCode, { host = 'localhost' } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !signInCode) return null;
  try {
    const url = new URL(`http://${host}:${port}/?signin=${encodeURIComponent(signInCode)}`);
    const ok = url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname) && Number(url.port) === port && !url.username && !url.password;
    return ok ? url.href : null;
  } catch {
    return null;
  }
}

// What a failed opener may say: an error code alone (ENOENT), never its
// message, path or arguments, which carry the link.
function openerErrorCode(error) {
  const code = String(error?.code ?? '');
  return /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? code : 'OPEN_FAILED';
}

/**
 * Hands `url` to the default browser: rundll32's URL handler on Windows,
 * `open` on macOS, xdg-open elsewhere; an argument list, no shell, detached.
 * `{ opened: true }` once the handler started, else `{ opened: false, error }`
 * with an error code only.
 */
export function openInBrowser(url, { platform = process.platform, spawnImpl } = {}) {
  const [command, args] = platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  return new Promise((resolve) => {
    let child = null;
    try {
      child = spawnImpl(command, args, { detached: true, stdio: 'ignore', windowsHide: true, shell: false });
    } catch (error) {
      resolve({ opened: false, error: openerErrorCode(error) });
      return;
    }
    if (typeof child?.once !== 'function') return resolve({ opened: false, error: 'OPEN_FAILED' });
    child.once('error', (error) => resolve({ opened: false, error: openerErrorCode(error) }));
    child.once('spawn', () => {
      child.unref?.();
      resolve({ opened: true });
    });
  });
}

/** `oar relays`' lines: one per relay. */
export function pairedRelayLines(relays = []) {
  if (!relays.length) return ['[oar] No paired relays. Pair one in the web UI: Settings → Relays.'];
  return relays.map((entry) => `[oar] ${entry.name || '(no name)'}  ${entry.url}  ${entry.online ? 'online' : 'offline'}${entry.lastSeenAt ? `, last seen ${entry.lastSeenAt}` : ''}`);
}

// What a relay that is still bringing its database over is doing.
export function takeoverLine(takeover, logDir) {
  const what = takeover ? ` (${takeover.from}, ${Math.max(1, Math.round(Number(takeover.bytes || 0) / 1048576))} MB)` : '';
  const doing = {
    backup: `is backing up its database${what} before this version's migrations`,
    compare: `is comparing its two database files${what}`,
    'wait-backup': `is waiting for \`oar backup\` (process ${takeover?.waitingFor}) to finish before its own backup`,
  }[takeover?.task] || `is bringing over the database it ran on until now${what}`;
  return `[oar] The relay${takeover ? ` (process ${takeover.pid})` : ''} ${doing} and is still running; it answers once that is done. Its log: ${path.join(String(logDir || ''), 'server.log')}`;
}

// The line(s) `oar start` and friends print for ensureRelayRunning's result.
export function reportRelayStart(result, logger) {
  // A port held by something else was already explained.
  if (result.how === 'port-taken') return;
  if (result.how === 'bringing-over') {
    logger.log(takeoverLine(result.takeover, result.logDir));
    return;
  }
  if (!result.ok && result.stoppedOnPurpose) {
    logger.error?.(`[oar] The relay stopped on purpose; the reason is the last line of ${path.join(result.logDir, 'server-err.log')}. Fix that, then run: oar start`);
    return;
  }
  if (!result.ok) {
    logger.error?.(`[oar] The relay did not come up — see ${result.how === 'service' ? 'journalctl --user -u oar' : path.join(result.logDir, 'server-err.log')}`);
    if (result.lock?.known) logger.error?.(`[oar] The lock ${result.lock.path} is held by relay process ${result.lock.pid} (started ${result.lock.startedAt}): oar stop, or end process ${result.lock.pid}.`);
    else if (result.lock) logger.error?.(`[oar] The lock ${result.lock.path} names process ${result.lock.pid}, which cannot be told to be a relay: if no relay is running, end process ${result.lock.pid} or delete the lock.`);
    return;
  }
  if (result.how === 'already') {
    logger.log('[oar] The relay is already running. It keeps the version and settings it started with until you restart it: oar restart');
  } else if (result.how === 'service') {
    logger.log('[oar] The relay is running as a systemd user service (systemctl --user status oar).');
  } else {
    logger.log(`[oar] The relay is running in the background (log: ${path.join(result.logDir, 'server.log')}). After a reboot, start it again with: oar start`);
  }
}
