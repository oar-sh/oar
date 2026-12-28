#!/usr/bin/env node
// A smoke test of a relay built from this checkout, per provider, through
// its own HTTP API: the wiring the unit tests cannot see, because they import
// modules and inject services.
//
//   node scripts/relay-smoke.mjs [flags]          (or: pnpm run smoke:relay [flags])
//
// Two throwaway relays, each in a scratch state root of its own (data folder,
// config, HOME, temp, port; see tests/helpers/scratch-relay-env.mjs), never a
// live relay's:
//
//  A. static: the runtime under tests/helpers/runtime-probe.mjs (no
//     injection, no agent CLI). Every parameterless GET under /api and every
//     /api/settings/* POST but a few that reach past the box must answer
//     without 501 or "service missing"; every worker entry file is started by
//     its path, and through a link whose path has a space, and must reach its
//     main (fail fast without a session id, not exit 0 in silence).
//  B. live: `node server/server.js` as a real relay starts, with workers.
//     Per provider kind (from the registries, see relay-smoke-checks.mjs):
//     bootstrap → runtime_sessions.provider_type → the launched worker's kind;
//     then, with a credential, a turn, a steer into a running turn, a
//     background task's continuation turn and a relay_tool call.
//
// Flags:
//   --keys-from <dir>        a relay data folder whose database is opened
//                            read-only for the provider key rows alone
//   --key-file <kind>=<path> a file holding one kind's key (repeatable)
//   --claude-config-dir <d>  a Claude login folder for the subscription kind
//                            (never the account's own ~/.claude nor a relay
//                            folder); without it that kind's live checks SKIP
//   --only <kind,...>        the provider kinds to run (static checks always)
//   --model <kind>=<id>      a model other than the kind's cheapest
//   --static-only            relay A and the bindings without live turns;
//                            no key is read, placeholders only
//   --json <path>            the summary (default: <scratch>/relay-smoke-<time>.json)
//   --scratch <dir>          the folder the state roots go in (default: the temp folder)
//   --live-dir <dir>         one more folder a live relay uses (repeatable)
//   --timeout <s>            per turn (default 240)
//   --keep                   keep the state roots, without their databases
//
// A provider without a usable credential SKIPs its live checks. Exit 0 =
// nothing failed (SKIP alone is 0), 1 = a check failed, 2 = refused to run
// (an unknown flag too).
// No key is printed, logged or written: every line and the summary pass the
// redaction of relay-smoke-lib.mjs, and keys reach the scratch relay only
// through its settings routes.

import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

import { resolveDatabaseFile } from '../server/services/database-file.mjs';

import {
  FAIL, PASS, SKIP,
  accountHomedir, buildSummary, claudeConfigDirProblem, createCleanups, createResults, finishStateRoot, formatRow, isInsideDir, isOwnListener,
  linuxListenInodes, liveRelayDirs, netstatListenPids, parseArgs, redact, scratchPathProblems, summarize,
  TMUX_DIR_PREFIX, runPart, tmuxDirProblem, treeKillCommand,
} from './relay-smoke-lib.mjs';
import {
  LIVE_CHECKS, cheapModel, checkBinding, checkLive, checkRoutes, checkWorkersByPath, collectCredentials, credentialBody, credentialSpec,
  isUsable, keysFromDataDir, keysFromFiles, liveKinds, pinsToDrop, placeholderRows, saveCredential, stopWorkers,
} from './relay-smoke-checks.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = 'usage: relay-smoke.mjs [--keys-from <dir>] [--key-file kind=path] [--claude-config-dir <dir>] [--only kinds] [--model kind=id] [--static-only] [--json path] [--scratch dir] [--live-dir dir] [--timeout s] [--keep]';

function refuse(message) {
  process.stderr.write(`relay-smoke: ${message}\n`);
  process.exit(2);
}

let args;
try {
  args = parseArgs(process.argv.slice(2), {
    flags: ['keep', 'static-only', 'help'],
    values: ['keys-from', 'claude-config-dir', 'only', 'json', 'scratch', 'timeout'],
    repeated: ['key-file', 'model', 'live-dir'],
  });
} catch (error) {
  refuse(`${error.message}\n${USAGE}`);
}
if (args.help) { process.stdout.write(`${USAGE}\n`); process.exit(0); }

// ─── Refusals, before anything is written ──────────────────────────────────
// Every check that can refuse the run comes first: a refused run leaves no
// folder behind (not the scratch folder, not inside a live relay's).

const scratchParent = path.resolve(args.scratch || os.tmpdir());
// The folders a live relay uses; the keys source is one of them.
const home = accountHomedir();
const liveDirs = liveRelayDirs({ hostEnv: process.env, homedir: home, checkouts: [repoRoot], extra: [...(args['live-dir'] || []), ...(args['keys-from'] ? [args['keys-from']] : [])] });
if (liveDirs.some((dir) => isInsideDir(dir, scratchParent) || isInsideDir(scratchParent, dir))) {
  refuse('the scratch folder is a live relay folder, inside one, or holds one');
}
{
  const problem = tmuxDirProblem({ scratchParent, uid: process.getuid?.() });
  if (problem) refuse(problem);
}
if (args['claude-config-dir']) {
  const problem = claudeConfigDirProblem(path.resolve(args['claude-config-dir']), { liveDirs });
  if (problem) refuse(`--claude-config-dir refused: ${problem}`);
}
const allKinds = liveKinds();
const only = args.only ? String(args.only).split(',').map((kind) => kind.trim()).filter(Boolean) : null;
for (const kind of only || []) if (!allKinds.includes(kind)) refuse(`--only names ${kind}, not a provider kind of this checkout (${allKinds.join(', ')})`);
const kinds = only ? allKinds.filter((kind) => only.includes(kind)) : allKinds;
const models = Object.fromEntries((args.model || []).map((entry) => entry.split(/=(.*)/s, 2)));
for (const [flag, entries] of [['key-file', args['key-file']], ['model', args.model]]) {
  for (const entry of entries || []) if (String(entry).indexOf('=') <= 0) refuse(`--${flag} takes kind=value, not ${JSON.stringify(entry)}`);
}

// ─── The scratch folder ────────────────────────────────────────────────────
// Every state root is made in it (createStateRoot uses
// the temp folder), and the default summary goes there.
fs.mkdirSync(scratchParent, { recursive: true });
for (const key of ['TMPDIR', 'TEMP', 'TMP']) process.env[key] = scratchParent;
// Its relays' ports stay above the ones a host's own services use.
if (!process.env.RELAY_E2E_PORT_FLOOR) process.env.RELAY_E2E_PORT_FLOOR = '40000';

const { bootRuntime } = await import('../tests/helpers/runtime-boot.mjs');
const { createScratchRelayEnv, scratchRelayDescendants, stillRunning } = await import('../tests/helpers/scratch-relay-env.mjs');
const { reserveFreePort, waitForServerReady } = await import('../tests/relay-server-harness.mjs');
const { resolveTestSdkDir } = await import('../server/services/agent-sdk-paths.mjs');

const secrets = [];
// Stopped mid-run (a Ctrl-C, the heavy wrapper's limit): the relays stop
// and the scratch goes (or loses its keys, with --keep) all the same.
const cleanups = createCleanups();
const results = createResults({ secrets: () => secrets });
const add = results.add.bind(results);
results.add = (...row) => {
  const added = add(...row);
  process.stdout.write(`${formatRow(added, secrets)}\n`);
  return added;
};
const note = (text) => process.stderr.write(`${redact(`[relay-smoke] ${text}`, secrets)}\n`);
const startedAt = new Date().toISOString();
const timeoutMs = Math.max(30, Number(args.timeout || 240)) * 1000;
const commit = (() => { try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', windowsHide: true }).trim(); } catch { return null; } })();

function guard(stateRoot, env) {
  const problems = scratchPathProblems({ scratchRoot: stateRoot, env, liveDirs });
  if (problems.length) throw Object.assign(new Error(`refused: ${problems.join('; ')}`), { refused: true });
}

// ─── Kinds and credentials ─────────────────────────────────────────────────

// Under --static-only no key is read at all: the scratch relay gets
// placeholders only, and its dead-port pins stay.
const staticOnly = !!args['static-only'];
const credentials = collectCredentials({
  staticOnly,
  keysFrom: args['keys-from'] ? path.resolve(args['keys-from']) : null,
  keyFiles: args['key-file'],
  readKeysFrom: (dir) => keysFromDataDir(dir, kinds, { openDatabase: (file, options) => new Database(file, options) }),
  readKeyFiles: keysFromFiles,
});
for (const entry of Object.values(credentials)) if (entry?.value) secrets.push(entry.value);
if (args['claude-config-dir']) {
  const dir = path.resolve(args['claude-config-dir']);
  if (staticOnly) credentials.claude = { reason: '--static-only' };
  else if (!fs.existsSync(path.join(dir, '.credentials.json'))) credentials.claude = { reason: 'no .credentials.json in --claude-config-dir' };
  else credentials.claude = { configDir: dir, source: 'claude-config-dir' };
} else {
  credentials.claude = { reason: 'subscription login not shared (opt in with --claude-config-dir)' };
}
const usable = (kind) => isUsable(credentials[kind], { staticOnly });
const missingReason = (kind) => credentials[kind]?.reason || 'no credential';

// ─── Stopping only what we started ─────────────────────────────────────────

async function listenerPidsOf(port, candidates) {
  if (process.platform === 'win32') {
    const netstat = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'NETSTAT.EXE');
    return netstatListenPids(execFileSync(netstat, ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true })
      + execFileSync(netstat, ['-ano', '-p', 'TCPv6'], { encoding: 'utf8', windowsHide: true }), port);
  }
  if (process.platform === 'linux') {
    const tables = ['/proc/net/tcp', '/proc/net/tcp6'].map((file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } });
    const inodes = linuxListenInodes(tables, port);
    const out = new Set();
    for (const pid of candidates) {
      let fds = [];
      try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch { continue; }
      for (const fd of fds) {
        let link = '';
        try { link = fs.readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { continue; }
        const match = /^socket:\[(\d+)\]$/.exec(link);
        if (match && inodes.has(match[1])) { out.add(pid); break; }
      }
    }
    return out;
  }
  const text = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
  return new Set(text.split(/\s+/).filter(Boolean).map(Number));
}

/**
 * The relay's own stop, sent only to the child we spawned: some process of
 * its tree must listen on the port, else no request goes out and the child
 * is killed instead. Then every process left of its tree is killed.
 */
async function stopRelay({ proc, port, baseUrl, token, exited, tmuxDir }) {
  let tree = [];
  try { tree = (await scratchRelayDescendants(proc.pid)).map((entry) => Number(entry.processId)); } catch {}
  const own = await isOwnListener({ port, ownPids: [proc.pid, ...tree], listenerPidsOf });
  if (own) {
    try {
      await fetch(`${baseUrl}/api/relay/shutdown`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ restart: false, immediate: true, reason: 'relay-smoke', requestedBy: 'relay-smoke' }),
      });
    } catch {}
  } else {
    note(`port ${port} is not held by the relay this run started: no shutdown request sent`);
  }
  const ended = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve(null), 15_000))]);
  if (!ended) { try { proc.kill('SIGKILL'); } catch {} }
  if (tmuxDir && process.platform !== 'win32') {
    try { execFileSync('tmux', ['kill-server'], { env: { PATH: '/usr/bin:/bin', TMUX_TMPDIR: tmuxDir }, stdio: 'ignore' }); } catch {}
  }
  for (const left of stillRunning(tree.map((pid) => ({ processId: pid })))) {
    try { process.kill(Number(left.processId), 'SIGKILL'); } catch {}
  }
}

function clientOf(baseUrl, token) {
  return {
    async call(method, route, body) {
      const response = await fetch(`${baseUrl}${route}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
      const text = await response.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      return { status: response.status, json, text };
    },
  };
}

/**
 * A state root at the end: deleted, or with --keep kept without its
 * database (main, -wal, -shm), since a deleted row leaves its bytes in a
 * freed page. A file that cannot be deleted fails the run, loudly.
 */
function finishRoot(label, stateRoot, dataDir, cleanup) {
  const { kept, failed } = finishStateRoot({ keep: !!args.keep, stateRoot, dataDir, cleanup });
  if (failed.length) {
    process.stderr.write(`relay-smoke: FAILED to delete the database of kept relay ${label}: ${failed.map((file) => redact(file, secrets)).join(', ')}; delete it by hand\n`);
    results.add('relay', `keep ${label}`, FAIL, `database not deleted from the kept state root: ${failed.length} file(s)`);
    keepFailed = true;
  }
  if (kept) note(`kept relay ${label} state root ${stateRoot}${failed.length ? '' : ' (its database deleted)'}`);
}
let keepFailed = false;

// ─── A: static ─────────────────────────────────────────────────────────────

async function runStatic() {
  let handle;
  try {
    handle = await bootRuntime({
      envChange: (env) => {
        guard(env.RUNTIME_PROBE_ROOT, env);
        return env;
      },
    });
  } catch (error) {
    if (error.refused) refuse(error.message);
    results.add('relay', 'boot', FAIL, String(error?.message || error).split('\n')[0]);
    return;
  }
  secrets.push(handle.token);
  const finishA = cleanups.add(async () => {
    await stopRelay({ proc: handle.proc, port: handle.port, baseUrl: handle.baseUrl, token: handle.token, exited: handle.exited });
    finishRoot('A', handle.stateRoot, path.dirname(handle.databasePath), () => handle.cleanup());
  });
  try {
    const probe = handle.readProbe() || {};
    const outside = [...(probe.refusedDatabases || []), ...(probe.writesOutside || []).map((write) => write?.path || write)];
    results.add('relay', 'boot', outside.length ? FAIL : PASS, outside.length ? `outside the state root: ${outside.slice(0, 3).join(', ')}` : `ready in ${handle.readyMs} ms, no injection`);
    await checkRoutes(clientOf(handle.baseUrl, handle.token), probe.routes || [], results);

    // The space-path link: to the checkout, inside the scratch.
    const linkParent = path.join(handle.stateRoot, 'worker link');
    fs.mkdirSync(linkParent, { recursive: true });
    const linkRoot = path.join(linkParent, 'oar checkout');
    let linked = linkRoot;
    try { fs.symlinkSync(repoRoot, linkRoot, process.platform === 'win32' ? 'junction' : 'dir'); } catch { linked = null; }
    if (!linked) results.add('relay', 'worker-main space-path', FAIL, 'could not make the link');
    const workerEnv = { ...handle.env };
    for (const key of ['RUNTIME_PROBE_ROOT', 'RUNTIME_PROBE_OUT', 'RUNTIME_PROBE_PORT', 'SESSION_ID']) delete workerEnv[key];
    // The agent SDKs, which a relay hands its workers: the test SDK folder.
    const testSdkDir = resolveTestSdkDir({ env: process.env });
    if (testSdkDir) workerEnv.OAR_TEST_SDK_DIR = testSdkDir;
    await checkWorkersByPath({ root: repoRoot, linkRoot: linked, env: workerEnv, results, timeoutMs: 20_000 });
    try { fs.unlinkSync(linkRoot); } catch { try { fs.rmdirSync(linkRoot); } catch {} }
  } finally {
    await finishA();
  }
}

// ─── B: bindings and live checks ───────────────────────────────────────────

/** Rows written into the scratch relay's own database (a placeholder key and its switch, never a real key). */
function seedScratchRows(scratch, rows) {
  const { path: file } = resolveDatabaseFile(scratch.dataDir);
  if (!isInsideDir(scratch.stateRoot, file) || !Object.keys(rows).length) return;
  let db;
  try {
    db = new Database(file, { fileMustExist: true });
    const write = db.prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at');
    const at = new Date().toISOString();
    for (const [key, value] of Object.entries(rows)) write.run(key, value, at);
  } catch (error) {
    note(`placeholder rows not written: ${error.message}`);
  } finally { try { db?.close(); } catch {} }
}

function readCosts(databasePath, conversations) {
  const costs = {};
  let db;
  try {
    db = new Database(databasePath, { readonly: true, fileMustExist: true });
    const read = db.prepare('SELECT SUM(cost_usd) AS cost, COUNT(*) AS turns FROM turn_token_usage WHERE conversation_id = ?');
    for (const [kind, id] of Object.entries(conversations)) {
      const row = read.get(id);
      if (row?.turns) costs[kind] = Math.round(Number(row.cost || 0) * 10_000) / 10_000;
    }
  } catch {} finally { try { db?.close(); } catch {} }
  return costs;
}

async function runLive() {
  const token = `relay-smoke-owner-${crypto.randomBytes(16).toString('hex')}`;
  secrets.push(token);
  const port = await reserveFreePort();
  const sdkDir = resolveTestSdkDir({ env: process.env });
  const scratch = await createScratchRelayEnv({
    port,
    config: { authToken: token },
    overrides: {
      // Workers run: this relay launches real session workers.
      COPILOT_WEB_RELAY_DISABLE_CLI_SPAWN: '',
      ...(sdkDir ? { OAR_SDK_DIR: sdkDir } : {}),
    },
  });
  const env = { ...scratch.env };
  // tmux's socket goes in a short folder of its own beside the state root:
  // inside the state root the socket path can be too long for a Unix socket.
  const tmuxDir = process.platform === 'win32' ? null : fs.mkdtempSync(path.join(scratchParent, TMUX_DIR_PREFIX));
  if (tmuxDir) env.TMUX_TMPDIR = tmuxDir;
  const dropTmuxDir = () => { if (tmuxDir) { try { fs.rmSync(tmuxDir, { recursive: true, force: true }); } catch {} } };
  // The dead-port pins of the harness go only where a real key will be used.
  for (const key of pinsToDrop(credentials, { staticOnly })) delete env[key];
  if (credentials.claude?.configDir) env.CLAUDE_CONFIG_DIR = credentials.claude.configDir;
  try { guard(scratch.stateRoot, env); } catch (error) { scratch.cleanup(); dropTmuxDir(); refuse(error.message); }

  const missingSdks = (() => {
    try { execFileSync(process.execPath, [path.join(repoRoot, 'scripts', 'check-test-sdks.mjs')], { cwd: repoRoot, stdio: 'pipe', windowsHide: true }); return ''; } catch (error) { return String(error.stdout || error.message).split('\n').find((line) => /Missing/.test(line)) || 'test SDK folder not ready'; }
  })();
  if (missingSdks) results.add('relay', 'sdks', FAIL, `${missingSdks} (fill with: pnpm run test:sdks)`);

  let output = '';
  const proc = spawn(process.execPath, [path.join(repoRoot, 'server', 'server.js'), '--token', token, '--port', String(port), '--owner-pid', String(process.pid)], {
    cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const keep = (chunk) => { output = (output + chunk).slice(-20_000); };
  proc.stdout.on('data', keep);
  proc.stderr.on('data', keep);
  const exited = new Promise((resolve) => proc.once('exit', (code, signal) => resolve({ code, signal })));
  const baseUrl = `http://127.0.0.1:${port}`;
  const client = clientOf(baseUrl, token);
  let ready = false;
  const finishB = cleanups.add(async () => {
    // Its workers first: the relay's own stop leaves them running.
    let workers = { stopped: [], failed: [], pids: [] };
    if (ready) workers = await stopWorkers(client);
    for (const failure of workers.failed) note(`worker not stopped through the relay: ${failure}`);
    await stopRelay({ proc, port, baseUrl, token, exited, tmuxDir });
    const left = stillRunning(workers.pids.map((pid) => ({ processId: pid })));
    for (const entry of left) {
      const command = treeKillCommand(entry.processId);
      try {
        if (command) execFileSync(command[0], command[1], { stdio: 'ignore', windowsHide: true });
        else process.kill(Number(entry.processId), 'SIGKILL');
      } catch {}
    }
    const still = stillRunning(left);
    if (still.length) results.add('relay', 'workers-stopped', FAIL, `${still.length} session worker(s) still running after the run: pid ${still.map((entry) => entry.processId).join(', ')}`);
    dropTmuxDir();
    finishRoot('B', scratch.stateRoot, scratch.dataDir, () => scratch.cleanup());
  });
  const conversations = {};
  try {
    try {
      await waitForServerReady(baseUrl, token, proc, 90_000, { windows: 3, log: () => {} });
      ready = true;
      results.add('relay', 'live-boot', PASS, 'server/server.js ready, workers allowed');
    } catch (error) {
      results.add('relay', 'live-boot', FAIL, `${error.message}: ${output.split('\n').filter(Boolean).slice(-2).join(' | ')}`);
      for (const kind of kinds) results.skipAll(kind, ['binding', ...LIVE_CHECKS], 'the live relay did not start');
      return {};
    }
    const sessions = await client.call('POST', '/api/settings/agent-sessions', { enabled: true });
    if (sessions.status !== 200) note(`agent sessions could not be switched on: HTTP ${sessions.status}`);
    const workspace = path.join(scratch.stateRoot, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });

    for (const kind of kinds) {
      const live = usable(kind);
      const spec = credentialSpec(kind);
      if (spec?.route) {
        const body = credentialBody(kind, credentials[kind], { staticOnly });
        const saved = await saveCredential(client, kind, body);
        results.add(kind, 'credential', saved.ok ? PASS : FAIL, saved.ok
          ? (spec.settingKey ? `${usable(kind) && credentials[kind]?.value ? 'key' : 'placeholder key'} saved through ${spec.route}` : `switched on through ${spec.route}`)
          : `could not be saved: ${saved.reason}`);
        if (!saved.ok) {
          // The binding still runs: the placeholder's rows go into this
          // relay's own database, as its route would have written them, and
          // what a chat of this kind is bound as is a finding of its own.
          seedScratchRows(scratch, placeholderRows(kind));
          const conversationId = await checkBinding(client, { kind, model: models[kind] || cheapModel(kind), workspace, results });
          if (conversationId) conversations[kind] = conversationId;
          if (live) for (const check of LIVE_CHECKS) results.add(kind, check, FAIL, 'the credential could not be saved');
          else results.skipAll(kind, LIVE_CHECKS, args['static-only'] ? '--static-only' : missingReason(kind));
          continue;
        }
      }
      const model = models[kind] || cheapModel(kind);
      const conversationId = await checkBinding(client, { kind, model, workspace, results });
      if (conversationId) conversations[kind] = conversationId;
      if (!live) { results.skipAll(kind, LIVE_CHECKS, args['static-only'] ? '--static-only' : missingReason(kind)); continue; }
      note(`${kind}: live checks on ${model}`);
      await checkLive(client, { kind, conversationId, results, timeoutMs });
    }
    return readCosts(resolveDatabaseFile(scratch.dataDir).path, Object.fromEntries(kinds.filter(usable).filter((kind) => conversations[kind]).map((kind) => [kind, conversations[kind]])));
  } finally {
    await finishB();
  }
}

// ─── Run ───────────────────────────────────────────────────────────────────

note(`commit ${commit || '(unknown)'} on ${process.platform}; kinds ${kinds.join(', ')}`);
// A part that throws is a FAIL row of its own; the summary is still written.
await runPart(results, 'static', runStatic);
const costs = await runPart(results, 'live', runLive);
for (const [kind, cost] of Object.entries(costs || {})) process.stdout.write(`cost  ${kind.padEnd(12)}  $${cost.toFixed(4)}\n`);
const summary = buildSummary({ rows: results.rows, commit, startedAt, endedAt: new Date().toISOString(), providers: kinds, costs: costs || {}, secrets });
const jsonPath = path.resolve(args.json || path.join(scratchParent, `relay-smoke-${startedAt.replace(/[:.]/g, '-')}.json`));
fs.writeFileSync(jsonPath, `${JSON.stringify(summary, null, 2)}\n`);
const totals = summarize(results.rows);
process.stdout.write(`relay-smoke: ${totals.pass} PASS, ${totals.fail} FAIL, ${totals.skip} SKIP; summary ${jsonPath}\n`);
process.exit(keepFailed ? 1 : totals.exitCode);
