/**
 * Launching an isolated relay server.
 *
 * This is the isolation contract for e2e, extracted from run-e2e.mjs so the two
 * callers cannot drift apart:
 *
 *  - `run-e2e.mjs` boots the one server every spec shares; and
 *  - a spec that needs a *differently configured* relay (one that launches
 *    workers, say, which the shared server never does) boots its own throwaway
 *    server with the same isolation guarantees.
 *
 * The guarantee that matters: a test server must see none of the host's state —
 * not its config file, not its home directory, not its session-state dir, not
 * its Copilot/Claude credentials. A spec that passes in-suite but fails alone is
 * usually a leak in exactly this env block.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveTestSdkDir } from "../server/services/agent-sdk-paths.mjs";
import { resolveDatabaseFile } from "../server/services/database-file.mjs";
import { TMUX_WORKER_EXPORTED_ENV_VARS, WORKER_SECRET_ENV_VARS } from "../server/services/session-worker-launch-service.mjs";
import { redactSecretsInText } from "../server/services/worker-secret-redaction.mjs";
import { FETCH_BAD_PORTS } from "./helpers/fetchable-port.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const repoRoot = path.resolve(__dirname, "..");
export const serverScript = path.join(repoRoot, "server", "server.js");

// A relay's output as it may be printed or attached to a report: the token it
// was started with, session keys and sign-in codes (`oarc1_…`, like every
// `oar?1_` credential), file capabilities (`fc1.…`), Bearer values and token
// query parameters are replaced.
const RELAY_LOG_PATTERNS = [
  /\boar[a-z]\d?_[A-Za-z0-9_-]{8,}/g,
  /\bfc1\.[A-Za-z0-9_.-]+/g,
  /(\bBearer\s+)[^\s"',;]+/gi,
  /([?&](?:token|signin|k)=)[^\s&"'#]+/gi,
];

export function redactRelayLog(text, secrets = []) {
  let out = redactSecretsInText(String(text || ""), secrets.filter(Boolean).map(String));
  for (const pattern of RELAY_LOG_PATTERNS) {
    out = out.replace(pattern, (match, prefix) => (typeof prefix === "string" ? `${prefix}[redacted]` : "[redacted]"));
  }
  return out;
}

/**
 * Redacts a stream line by line: a chunk's partial last line is held until
 * its newline comes (or `end()`), so a secret split across two chunks is
 * never written unredacted. `write` gets redacted text only.
 */
export function createRedactingLineWriter(write, secrets = []) {
  let pending = "";
  return {
    push(text) {
      pending += String(text ?? "");
      const cut = pending.lastIndexOf("\n");
      if (cut < 0) return;
      const lines = pending.slice(0, cut + 1);
      pending = pending.slice(cut + 1);
      write(redactRelayLog(lines, secrets));
    },
    end() {
      if (!pending) return;
      const rest = pending;
      pending = "";
      write(redactRelayLog(rest, secrets));
    },
  };
}

// The last `bytes` of a stream's output, from a line start: a cut through a
// line could leave a secret's tail that no pattern knows.
function tailFromLineStart(text, bytes) {
  if (text.length <= bytes) return text;
  const tail = text.slice(-bytes);
  const newline = tail.indexOf("\n");
  return newline >= 0 ? tail.slice(newline + 1) : "";
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const TEST_FILE = /\.(test|spec)\.m?[jt]s$/;

/** The files of the calls that led here, innermost first (async callers included). */
function callStackFiles() {
  const prepare = Error.prepareStackTrace;
  const limit = Error.stackTraceLimit;
  try {
    Error.stackTraceLimit = 50;
    Error.prepareStackTrace = (_, frames) => frames;
    const frames = new Error().stack;
    if (!Array.isArray(frames)) return [];
    return frames.map((frame) => {
      const name = String(frame.getFileName?.() || "");
      return name.startsWith("file:") ? fileURLToPath(name) : name;
    });
  } catch {
    return [];
  } finally {
    Error.prepareStackTrace = prepare;
    Error.stackTraceLimit = limit;
  }
}

/**
 * The test or spec file that asked, or "": the nearest one on the call stack,
 * else the script this process runs. The stack comes first because a
 * Playwright worker or run-e2e.mjs runs the spec from a script of its own.
 */
export function callerLabel({ script = process.argv[1] } = {}) {
  for (const file of [...callStackFiles(), String(script || "")]) {
    if (TEST_FILE.test(file)) return path.relative(repoRoot, file);
  }
  return "";
}

function reserveAnyFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = Number(addr?.port || 0);
      server.close((error) => {
        if (error) return reject(error);
        if (!port) return reject(new Error("Unable to allocate free test port"));
        resolve(port);
      });
    });
  });
}

/**
 * Whether `port` on 127.0.0.1 can be listened on now (it is closed again at
 * once).
 */
function portIsFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

const HIGHEST_PORT = 65535;

/**
 * A free port on 127.0.0.1. `RELAY_E2E_PORT_FLOOR` (e.g. 40000) keeps the
 * test relays above a range the host's own services use: the OS is asked
 * again until it hands out a port at or above it. The relay on that port is
 * reached by fetch, so a port fetch refuses is passed over the same way.
 *
 * An OS that hands out ports in order from low up (Windows with a dynamic
 * range from 1024) never reaches a high floor that way: then the ports at or
 * above the floor are tried one by one, from a random one on, so parallel
 * runs do not race for the same port. `allocate`, `isFree` and `random` are
 * for the tests.
 */
export async function reserveFreePort({
  floor: givenFloor,
  allocate = reserveAnyFreePort,
  isFree = portIsFree,
  random = Math.random,
  attempts = 200,
} = {}) {
  const setFloor = Number(givenFloor ?? process.env.RELAY_E2E_PORT_FLOOR ?? 0);
  const floor = Number.isInteger(setFloor) && setFloor > 0 ? setFloor : 0;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const port = await allocate();
    if (port >= floor && !FETCH_BAD_PORTS.has(port)) return port;
  }
  if (floor && floor <= HIGHEST_PORT) {
    const span = HIGHEST_PORT - floor + 1;
    const start = Math.floor(random() * span);
    for (let step = 0; step < span; step += 1) {
      const port = floor + ((start + step) % span);
      if (FETCH_BAD_PORTS.has(port)) continue;
      if (await isFree(port)) return port;
    }
  }
  throw new Error(floor
    ? `No free test port at or above ${floor}`
    : "No free test port that fetch calls");
}

/**
 * Waits until the relay answers /api/status; a relay that exits fails at once.
 *
 * With `windows` above 1 the wait runs in windows of `timeoutMs`: a window in
 * which the relay showed it is still starting (output since the window began,
 * as `progressAt()` tells, or a 5xx answer from /api/status) is followed by
 * another, up to `windows` in all, each extension logged with `label`. A
 * relay silent for a whole window fails at that window's end. Any other answer
 * that is not ready (a 401 for a wrong token, a 404) does not change with
 * waiting, so it earns no extension.
 */
export async function waitForServerReady(baseUrl, authToken, proc, timeoutMs = 30_000, {
  windows = 1,
  progressAt = () => 0,
  label = "",
  log = (line) => process.stderr.write(`${line}\n`),
} = {}) {
  const started = Date.now();
  const statusUrl = `${baseUrl}/api/status`;
  const named = label ? ` (${label})` : "";
  const seconds = (ms) => (ms / 1000).toFixed(1);
  let windowStart = started;
  let deadline = started + timeoutMs;
  let extensions = 0;
  let answeredAt = 0;

  for (;;) {
    if (proc.exitCode !== null) {
      throw new Error(`Server exited before readiness (code=${proc.exitCode})${named}`);
    }
    try {
      const response = await fetch(statusUrl, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (response.ok) return;
      if (response.status >= 500) answeredAt = Date.now();
    } catch {}
    const now = Date.now();
    if (now >= deadline) {
      const lastProgress = Math.max(answeredAt, Number(progressAt()) || 0);
      if (extensions + 1 >= windows || lastProgress < windowStart) break;
      extensions += 1;
      windowStart = deadline;
      deadline += timeoutMs;
      log(`[relay-server-harness] ${statusUrl}${named} not ready after ${seconds(now - started)} s, still starting `
        + `(last output or answer ${seconds(Math.max(0, now - lastProgress))} s ago): waiting up to ${seconds(deadline - started)} s`);
      continue;
    }
    await sleep(Math.min(250, deadline - now));
  }

  const extended = extensions ? `, extended ${extensions}× for a relay still starting` : "";
  throw new Error(`Timed out waiting for server readiness at ${statusUrl}${named} after ${seconds(Date.now() - started)} s${extended}`);
}

export function stopProcess(proc) {
  if (!proc || proc.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    proc.once("exit", finish);
    try { proc.kill("SIGTERM"); } catch {}

    setTimeout(() => {
      if (proc.exitCode === null) {
        try { proc.kill("SIGKILL"); } catch {}
      }
      finish();
    }, 2000);
  });
}

/**
 * A temp state root with the per-server directories laid out inside it. Every
 * home-derived path the relay reads points in here, so the server can address
 * nothing the developer actually uses.
 */
export function createStateRoot() {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-remote-e2e-"));
  const dataDir = path.join(stateRoot, "data");
  const claudeConfigDir = path.join(stateRoot, "claude-config");
  fs.mkdirSync(claudeConfigDir, { recursive: true });
  // "Logged in" for the stub CLI means this file exists; specs seed and read it
  // to control the starting account state (tests/claude-auth.spec.mjs).
  const claudeCredFile = path.join(claudeConfigDir, "credentials.json");
  // A stand-in for the CLI's bundled `copilot-sdk` directory. Nothing imports
  // it (no SDK worker is ever spawned here), but its presence in the launch env
  // is what the Copilot engine setting checks, so pinning it keeps the relay's
  // answer independent of whether the host has a Copilot CLI installed.
  const sdkStubDir = path.join(stateRoot, "copilot-sdk-stub");
  fs.mkdirSync(sdkStubDir, { recursive: true });
  fs.writeFileSync(path.join(sdkStubDir, "extension.js"), "// e2e stub — never imported\n");
  // On Windows the installed-Copilot search (copilot-sdk-runtime.mjs) walks
  // %LOCALAPPDATA%\copilot\pkg — a host path HOME/USERPROFILE overrides do not
  // touch. Left alone, an "isolated" relay finds the developer's real Copilot
  // CLI, stdio-spawns it at boot, and that app then manages a config.json in
  // the temp HOME — clobbering the relay's own config file with its comment
  // banner. Pointing LOCALAPPDATA into the state root closes the hole the same
  // way the XDG paths already are on POSIX (they live under HOME).
  const localAppDataDir = path.join(stateRoot, "AppData", "Local");
  fs.mkdirSync(localAppDataDir, { recursive: true });
  // The only directory the CLI install service is allowed to resolve provider
  // binaries from (COPILOT_WEB_RELAY_CLI_BIN_DIR below). Starts empty, so every
  // provider row reads "not installed" until a spec installs into it — see the
  // env block for why merely *preferring* it would not be enough.
  const cliBinDir = path.join(stateRoot, "cli-bin");
  fs.mkdirSync(cliBinDir, { recursive: true });
  // "Signed in to Grok" means `$HOME/.grok/auth.json` exists — that is what
  // readGrokCliAuthKey() (grok-billing-usage.mjs) reads and therefore what the
  // account row reports. HOME is this state root, so seeding or deleting this
  // file is how a spec sets the starting account state, exactly as
  // claudeCredFile is for Claude.
  const grokHomeDir = path.join(stateRoot, ".grok");
  fs.mkdirSync(grokHomeDir, { recursive: true });
  const grokAuthFile = path.join(grokHomeDir, "auth.json");
  // The stub's stand-in for the browser: `grok login --device-auth` polls until
  // one of these appears, then exits 0 (writing grokAuthFile) or non-zero.
  const grokLoginAuthorizedFile = path.join(stateRoot, "grok-login-authorized");
  const grokLoginDeniedFile = path.join(stateRoot, "grok-login-denied");
  // The relay runs from this checkout, whose database backups would go to
  // its own server/backups: they go into the state root instead. The rest
  // is what the relay writes into a config.json it does not find (its
  // DEFAULT_CONFIG). A spec that writes its own config.json keeps the key.
  const dbBackupsDir = path.join(stateRoot, "db-backups");
  fs.writeFileSync(
    path.join(stateRoot, "config.json"),
    `${JSON.stringify({
      authToken: "",
      port: 3333,
      pollIntervalMs: 3000,
      conversationSessionMode: "isolated",
      localhostOnly: true,
      dbBackups: { enabled: true, keep: 2, dir: dbBackupsDir },
    }, null, 2)}\n`,
    { mode: 0o600 },
  );
  return {
    dbBackupsDir,
    stateRoot,
    dataDir,
    claudeConfigDir,
    claudeCredFile,
    sdkStubDir,
    cliBinDir,
    localAppDataDir,
    grokAuthFile,
    grokLoginAuthorizedFile,
    grokLoginDeniedFile,
  };
}

export function removeStateRoot(stateRoot) {
  try { fs.rmSync(stateRoot, { recursive: true, force: true }); } catch {}
}

/**
 * What a relay hands each of its sessions: the per-launch exports and the
 * secrets (the session's agent token among them), as the relay's own launch
 * service lists them. A suite started from inside a relay session inherits
 * them; passed on, the test relay would run its workers from that relay's
 * install with that session's identity. Only the keys are removed.
 */
export const RELAY_SESSION_ENV_KEYS = Object.freeze([...new Set([...WORKER_SECRET_ENV_VARS, ...TMUX_WORKER_EXPORTED_ENV_VARS])]);

export function withoutRelaySessionEnv(env) {
  const next = { ...env };
  for (const key of RELAY_SESSION_ENV_KEYS) delete next[key];
  return next;
}

/**
 * The environment of the Playwright child run-e2e.mjs starts: the host's
 * without the relay session keys, and `vars` (what run-e2e publishes to the
 * specs) over it. The relays the specs boot get the same from startRelayServer.
 */
export function playwrightChildEnv(vars = {}, baseEnv = process.env) {
  return { ...withoutRelaySessionEnv(baseEnv), ...vars };
}

/**
 * The server environment. `overrides` is applied last so a spec-owned server can
 * deliberately relax one pin (the SDK path) or set a flag without copying the block.
 * `baseEnv` is what the pins go over: the host's environment for e2e, an
 * environment built from nothing for a scratch relay
 * (tests/helpers/scratch-relay-env.mjs). `testSdkDir` is the agent SDK store
 * the relay uses: the test SDK folder by default (null: none
 * pinned, the store under the temp HOME).
 */
export function buildRelayServerEnv({
  stateRoot,
  dataDir,
  claudeConfigDir,
  claudeCredFile,
  sdkStubDir,
  cliBinDir,
  localAppDataDir,
  grokAuthFile,
  grokLoginAuthorizedFile,
  grokLoginDeniedFile,
  allowCli = false,
  overrides = {},
  baseEnv = process.env,
  testSdkDir = resolveTestSdkDir({ env: process.env }),
} = {}) {
  const fixtures = path.join(repoRoot, "server", "services", "fixtures");
  // host-platform: each stub is one Node script behind two launchers, and only
  // the launcher is platform-specific — Windows cannot spawn a shebang .sh
  // (and the services' batch-launcher path expects a .cmd there, the same
  // shape a real npm-installed CLI has on that host).
  const stubExt = process.platform === "win32" ? ".cmd" : ".sh";
  // The test server must never spawn real Copilot CLI clients or Claude workers.
  // Set RELAY_E2E_ALLOW_CLI=1 explicitly (with user permission) to test live turns.
  const disableCliSpawn = allowCli ? "" : "1";

  return {
    ...withoutRelaySessionEnv(baseEnv),
    COPILOT_WORKSPACE_ROOT: repoRoot,
    // The package root, which a relay exports to its sessions: inherited, the
    // test server would report that install's version and commit and start
    // its workers from there instead of from this checkout.
    COPILOT_WEB_RELAY_ROOT: repoRoot,
    COPILOT_WEB_RELAY_DATA_DIR: dataDir,
    // The host's log folder must not be inherited (a relay that starts the
    // suite from one of its own sessions exports it): this server's console
    // log and worker logs stay in its own state.
    COPILOT_WEB_RELAY_LOG_DIR: path.join(stateRoot, "logs"),
    COPILOT_WEB_RELAY_CONFIG: path.join(stateRoot, "config.json"),
    // Every queued row belongs to its conversation's session, and this
    // server launches no worker (CLI spawn is disabled, see the end of this
    // block). A spec plays the worker through tests/helpers/fake-worker.mjs,
    // which registers the test process as the session's worker and keeps its
    // heartbeat while it holds a turn.
    // Kill the update-check service outright: the isolated test server must
    // never reach oar.sh, and update checking is opt-in anyway — a spec that
    // exercises the update flow un-pins this and points
    // OAR_UPDATE_MANIFEST_URL at its own stub server.
    OAR_NO_UPDATE_CHECK: "1",
    // Pinned so no host state leaks in: without it the relay derives the
    // path from whatever Copilot CLI the host happens to have installed, and
    // Copilot launches would find (or miss) an SDK differently per machine.
    COPILOT_SDK_PATH: sdkStubDir,
    // The startup SDK-session import sweep reads ~/.copilot/session-state:
    // on a developer host it would import the live relay's real Copilot
    // sessions into the "isolated" test server (seen as stray sidebar
    // conversations and startup DB contention). Point every home-derived
    // path at the temp state root so the server can see none of the
    // host's provider state.
    COPILOT_SESSION_STATE_DIR: path.join(stateRoot, "session-state"),
    HOME: stateRoot,
    USERPROFILE: stateRoot,
    // Windows twin of the HOME override: the installed-Copilot search walks
    // %LOCALAPPDATA%\copilot\pkg, and inheriting the host's would let the
    // "isolated" relay find and stdio-spawn the developer's real Copilot CLI —
    // which then manages a config.json inside the temp HOME, right on top of
    // the relay's own (see createStateRoot).
    ...(localAppDataDir ? { LOCALAPPDATA: localAppDataDir } : {}),
    // The Claude CLI reads CLAUDE_CONFIG_DIR ahead of HOME, and the relay
    // now passes it straight through to `claude auth …`; without an
    // override the "isolated" server would address the developer's real
    // Claude credentials.
    CLAUDE_CONFIG_DIR: claudeConfigDir,
    // Second belt: even with RELAY_E2E_ALLOW_CLI=1 the auth subcommands hit
    // a stub that only touches the temp state root, never the real CLI.
    COPILOT_WEB_RELAY_CLAUDE_AUTH_BIN: path.join(fixtures, `claude-auth-stub${stubExt}`),
    CLAUDE_AUTH_STUB_CRED_FILE: claudeCredFile,
    // The CLI kill switch below would otherwise refuse the auth spawns too.
    // This opt-in is only honoured together with the stub path above, so the
    // real `claude` still can never run here — see claude-auth-service.mjs.
    COPILOT_WEB_RELAY_CLAUDE_AUTH_ALLOW_STUB_SPAWN: "1",

    // --- Provider CLI install / update ------------------------------------
    // THE isolation lever for the CLI rows, and the reason this block is not
    // optional. An isolated relay still inherits the host's PATH — it has to,
    // it runs `node` — so `resolveCliBinary()` would otherwise find the
    // developer's own ~/.grok/bin/grok, ~/.local/bin/claude and npm-global
    // `copilot`, report them in /api/cli/status, and (once the stub pair below
    // re-enables spawning) actually execute them to read `--version` and run
    // `claude doctor`. This var *replaces* PATH and the descriptors' own bin
    // dirs rather than being preferred over them, so the host's installs are
    // not merely outranked — they are invisible.
    COPILOT_WEB_RELAY_CLI_BIN_DIR: cliBinDir,
    // Same paired-flag shape as the Claude auth stub above: the opt-in is only
    // honoured together with an explicit command override, so a relay with the
    // kill switch on can never end up running a real `curl … | bash`.
    COPILOT_WEB_RELAY_CLI_INSTALL_COMMAND: path.join(fixtures, `cli-install-stub${stubExt}`),
    COPILOT_WEB_RELAY_CLI_INSTALL_ALLOW_STUB_SPAWN: "1",
    // Where the stub's fake binary lands: the one directory above, so the
    // install really is followed by a resolve → bind → broadcast.
    CLI_INSTALL_STUB_BIN_DIR: cliBinDir,

    // --- Grok account (device-code login) ---------------------------------
    // Second belt again: the auth spawns are pointed at the stub, so the host's
    // real `grok` is never asked to log in — or, far worse, to log *out*.
    GROK_CLI_COMMAND: path.join(fixtures, `grok-stub${stubExt}`),
    COPILOT_WEB_RELAY_GROK_AUTH_ALLOW_STUB_SPAWN: "1",
    // The fake auth store, inside the temp HOME the relay already reads
    // ~/.grok/auth.json from, so the stub and readGrokCliAuthKey() agree.
    GROK_STUB_AUTH_FILE: grokAuthFile,
    GROK_STUB_SUCCESS_SENTINEL: grokLoginAuthorizedFile,
    GROK_STUB_FAILURE_SENTINEL: grokLoginDeniedFile,

    // --- Host suspend -----------------------------------------------------
    // A test relay must never actually sleep the developer's machine: the
    // deferred suspend (tests/host-suspend.spec.mjs) logs instead of running
    // SetSuspendState.
    OAR_HOST_SUSPEND_DRY_RUN: "1",
    // A relay that only just started holds a suspend back and keeps `all_idle`
    // waiting for 45 s, in case workers that outlived the runtime before it
    // have not reported yet. A test relay has no such workers and is asked
    // within seconds of its start; the spec about restarts
    // (tests/background-tasks-relay-restart.spec.mjs) un-pins this.
    OAR_BOOT_REPORTING_WINDOW_MS: "0",

    // --- Claude Cloud -----------------------------------------------------
    // A test relay must never reach the Anthropic API. The cloud client sends
    // the Claude login to its base URL, so that URL is pinned to a loopback
    // port nothing listens on, and a login token in the host's environment is
    // not inherited (the credentials file is already isolated through
    // CLAUDE_CONFIG_DIR above). tests/claude-cloud.spec.mjs overrides both for
    // its own relay: the URL of its fake API and a token only the fake knows.
    OAR_CLAUDE_CLOUD_API_BASE_URL: "http://127.0.0.1:9",
    CLAUDE_CODE_OAUTH_TOKEN: "",
    // The same for Claude API: a key saved in its tab is sent to this URL
    // when the relay lists the key's models. tests/claude-api-settings.spec.mjs
    // overrides it for its own relay with the URL of its fake API.
    OAR_ANTHROPIC_API_BASE_URL: "http://127.0.0.1:9",
    // The branch suggestions of New Chat → Claude Cloud come from
    // `git ls-remote` against GitHub; no e2e run may talk to it.
    OAR_CLAUDE_CLOUD_BRANCH_LOOKUP: "off",

    // --- Agent SDKs -------------------------------------------------------
    // The SDK store of a test relay is the test SDK folder
    // (npm run test:sdks fills it), never the host's: with HOME in the temp
    // state root, the relay would otherwise download every SDK it reconciles
    // into a fresh store at each start. A spec that tests the store itself
    // (agent-sdk-install, agent-sdk-first-chat) sets its own.
    ...(testSdkDir ? { OAR_SDK_DIR: testSdkDir } : {}),

    ...(disableCliSpawn ? { COPILOT_WEB_RELAY_DISABLE_CLI_SPAWN: disableCliSpawn } : {}),
    ...overrides,
  };
}

/**
 * Boot an isolated relay and wait for it to answer /api/status.
 *
 * Resolves to a handle carrying the paths a caller needs plus `stop()`, which
 * kills the process and removes the state root. A boot failure cleans up and
 * throws with the server's own output attached — the only way to see why a
 * server that never became ready gave up.
 */
export async function startRelayServer({
  token,
  port,
  ownerPid = process.pid,
  allowCli = false,
  // Session workers find their relay through the instance's config.json (port
  // and token), not through the server's command line: `--token` and `--port`
  // are never persisted. A spec whose relay really launches workers
  // (tests/claude-cloud.spec.mjs) has both written there before boot.
  persistWorkerConfig = false,
  // Receives the state root paths (and the port) and returns the overrides;
  // for a pin that has to name a path inside the state root.
  overrides = {},
  // The state root of an earlier handle (after its `kill()`): the relay
  // restarts on the same database and settings. Pass its port too.
  state = null,
  // How long a start may take: longer for a relay that backs its database
  // up or compares two database files first (fsyncs on a loaded disk). On a
  // slow run a relay still starting (output in the last window) gets up to
  // three more windows as long.
  readyTimeoutMs = 30_000,
  // Who waits, for the lines of a slow or failed start: the test file.
  label = callerLabel(),
  // A relay given its token on the command line recommends a new one: the
  // banner "Your relay token was readable by agents…" sits in the page's
  // flow above the transcript. It is dismissed once the relay is ready, so
  // the specs see the page they were written against; `true` keeps it.
  keepSecurityNotices = false,
  // How much of the relay's stdout and stderr is kept in memory (each).
  logTailBytes = 10_000,
  // A file the relay's output is appended to as it comes, redacted
  // (redactRelayLog): what a failed spec's report shows (relay-log-reporter.mjs).
  logFile = "",
  // The Copilot switch (Settings → Providers → Copilot) of a new state root.
  // On by default, as a relay in use has it: migration 0043 stores
  // `copilot_enabled` 'true' for every database in use, and the specs were
  // written against such a relay. Left alone, a new database decides it from
  // the CLI detection, and a test relay finds no Copilot CLI: off. `false`
  // starts the relay with Copilot off on purpose. A data folder that holds a
  // database already (a restart, a spec's own seed) keeps what it holds.
  copilot = true,
} = {}) {
  const resolvedPort = port || await reserveFreePort();
  const baseUrl = `http://127.0.0.1:${resolvedPort}`;
  const paths = state || createStateRoot();
  const newDatabase = resolveDatabaseFile(paths.dataDir).created;
  if (persistWorkerConfig) {
    const configPath = path.join(paths.stateRoot, "config.json");
    let existing = {};
    try { existing = JSON.parse(fs.readFileSync(configPath, "utf8")); } catch {}
    fs.writeFileSync(
      configPath,
      `${JSON.stringify({ ...existing, authToken: token, port: resolvedPort, localhostOnly: true }, null, 2)}\n`,
      { mode: 0o600 },
    );
  }
  const resolvedOverrides = typeof overrides === "function"
    ? overrides({ ...paths, port: resolvedPort })
    : overrides;

  let stdout = "";
  let stderr = "";
  let lastOutputAt = 0;

  const proc = spawn(
    process.execPath,
    [serverScript, "--token", token, "--port", String(resolvedPort), "--owner-pid", String(ownerPid)],
    {
      cwd: repoRoot,
      env: buildRelayServerEnv({ ...paths, allowCli, overrides: resolvedOverrides }),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );

  const tailBytes = Math.max(1_000, Number(logTailBytes) || 10_000);
  const writeLog = (text) => {
    if (!logFile || !text) return;
    try { fs.appendFileSync(logFile, text); } catch {}
  };
  // One writer per stream, so a held partial line is never joined with the
  // other stream's output.
  const stdoutLog = createRedactingLineWriter(writeLog, [token]);
  const stderrLog = createRedactingLineWriter(writeLog, [token]);
  proc.stdout?.on("data", (chunk) => {
    const text = String(chunk || "");
    lastOutputAt = Date.now();
    stdout = tailFromLineStart(stdout + text, tailBytes);
    stdoutLog.push(text);
  });
  proc.stdout?.on("end", () => stdoutLog.end());
  proc.stderr?.on("data", (chunk) => {
    const text = String(chunk || "");
    lastOutputAt = Date.now();
    stderr = tailFromLineStart(stderr + text, tailBytes);
    stderrLog.push(text);
  });
  proc.stderr?.on("end", () => stderrLog.end());
  proc.on("close", () => { stdoutLog.end(); stderrLog.end(); });

  const handle = {
    proc,
    port: resolvedPort,
    baseUrl,
    token,
    ...paths,
    get stdout() { return stdout; },
    get stderr() { return stderr; },
    // The kept output, redacted, for printing.
    relayLog: () => [
      stdout ? `--- relay stdout ---\n${redactRelayLog(stdout, [token])}` : "",
      stderr ? `--- relay stderr ---\n${redactRelayLog(stderr, [token])}` : "",
    ].filter(Boolean).join("\n"),
    cleanupStateRoot: () => removeStateRoot(paths.stateRoot),
    // The process only: the state root stays for a restart (`state`).
    kill: () => stopProcess(proc),
    state: paths,
    stop: async () => {
      await stopProcess(proc);
      removeStateRoot(paths.stateRoot);
    },
  };

  try {
    await waitForServerReady(baseUrl, token, proc, readyTimeoutMs, { windows: 4, progressAt: () => lastOutputAt, label });
  } catch (error) {
    await stopProcess(proc);
    removeStateRoot(paths.stateRoot);
    const suffix = [
      "[relay-server-harness] Server startup failed.",
      stdout ? `--- server stdout ---\n${redactRelayLog(stdout, [token])}` : "",
      stderr ? `--- server stderr ---\n${redactRelayLog(stderr, [token])}` : "",
    ].filter(Boolean).join("\n");
    throw new Error(`${error?.message || String(error)}\n${suffix}`);
  }

  if (!keepSecurityNotices) await dismissUpgradeNotice(baseUrl, token);
  if (newDatabase) {
    try {
      await setCopilotSwitch(baseUrl, token, copilot !== false);
    } catch (error) {
      await stopProcess(proc);
      removeStateRoot(paths.stateRoot);
      throw error;
    }
  }

  return handle;
}

// Through the switch's own route, as Settings sets it: the relay stores the
// value a relay in use holds. Switching on starts a model discovery, which
// finds no Copilot CLI here and runs nothing.
async function setCopilotSwitch(baseUrl, token, enabled) {
  const response = await fetch(`${baseUrl}/api/settings/copilot`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ enabled }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.enabled !== enabled) {
    throw new Error(`[relay-server-harness] Switching Copilot ${enabled ? "on" : "off"}: HTTP ${response.status}`);
  }
}

// The notices a harness relay raises: the token came from the command line
// (rotate-after-upgrade, and argv-token for the --token itself).
async function dismissUpgradeNotice(baseUrl, token) {
  for (const id of ["rotate-after-upgrade", "argv-token"]) {
    try {
      const response = await fetch(`${baseUrl}/api/auth/notices/${id}/dismiss`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: "{}",
      });
      if (!response.ok) console.warn(`[relay-server-harness] Dismissing the security notice ${id}: HTTP ${response.status}`);
    } catch (error) {
      console.warn(`[relay-server-harness] Dismissing the security notice ${id}: ${error?.message || error}`);
    }
  }
}
