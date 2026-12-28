#!/usr/bin/env node
// A proof on the pinned Codex build (@openai/codex, OAR's agent-SDK store)
// for the openai-codex worker (server/openai-codex-worker/): the real
// `codex app-server`, the real Responses tap and the worker's own turn
// runner, approval policy and lingering, against a fake Responses endpoint
// on the loopback interface. No real key is involved (the tap holds a
// placeholder) and nothing leaves the loopback interface: every proxy
// variable points at a trap that counts connections, which must stay at 0.
//
//   nice -n 19 node scripts/codex-fake-upstream-proof.mjs [--store=<dir>] [--work=<dir>] [--codex-version=<v>]
//
// --store: the Codex install (default: the ready one of the agent-SDK store).
// --work: where the data dir and the workspace go (default: a new dir under
//   the OS temp dir, which TMPDIR moves).
// --codex-version: a release other than the pin, to measure it (the proof
//   then checks the store's files against their own hashes, not the pin's).
//
// The workspace is a git repository whose config names a program for
// core.fsmonitor and diff.external (each leaves a marker outside the
// workspace when run), and holds .codex/rules/evil.rules with `allow` rules
// for bash and git and a `forbidden` rule for touch: it must never load.
//
// One app-server process for all of it, the turns in this order:
//   plan     plan mode: a write command does not write, a read command
//            runs. (Where the sandbox self-test fails, every command is
//            declined and the plan checks say so.)
//   b-plan   option B in plan mode (on-request, read-only, OAR's rules file):
//            1. a write OAR accepts (the proof forces the accept) runs inside
//               the sandbox and fails; an accepted git status starts no
//               fsmonitor program;
//            2. an unruled `touch` runs without an approval request and fails;
//            3. `/usr/bin/git status`, `bash -lc "git status"`, `env git
//               status` and `/opt/x/git status` reach OAR as requests;
//            4. evil.rules does not stop the prompt for git and bash.
//   agent    the same process in agent mode: the same write runs (a mode
//            switch per turn, no respawn).
//   b-agent  5. in agent mode the writes run, OAR's one-shot accept answers
//            every request, and git starts neither fsmonitor nor the external
//            diff (the env block in every mode); evil.rules' `forbidden`
//            does not apply.
// Then two more app-servers, each with one agent turn running `touch`:
//   d1       without the trust_level line: whether a repository's .codex/
//            rules load at all on this release (reported, not a check);
//   d2       with the trust_level line in thread/start's config only (the
//            plan chats' path): the repository's rules do not load.
//   u-plan   a plan chat (projectDir set) whose sandbox self-test has not
//            passed: approval policy untrusted, so an unruled `touch` and a
//            ruled `ls` reach OAR as requests and are declined; whether
//            Codex's own safe read `whoami` asks is reported.
// The model must also have been given the plan-mode git forms.
//   mcp      relay_tool on the oar MCP server sleeps past a short
//            tool_timeout_sec: the call ends as a timeout, the turn goes on.
//   bg       a command still running when its turn ends: a background row,
//            its late exit code, and a continuation turn with its note.
//   stop     a background `sleep 75`: the row's Stop goes to Codex
//            (thread/backgroundTerminals/terminate), the OS process is gone
//            (ps), the row settles as stopped, and OAR called process.kill
//            on nothing meanwhile (Codex's processId is not an OS pid).
//   sub      a sub-agent: a row from the spawn to the child's end.
//   err-*    upstream 401, 429, insufficient_quota and 500: the stable codes.
// Then: no tap token and no key in Codex's home, the tap saw only
// POST /v1/responses, the proxy trap saw nothing.
//
// It prints what it saw (names, counts, codes, never a value). Exit code 0 =
// all checks passed.

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { findReadyAgentSdkDir } from '../server/services/agent-sdk-paths.mjs';
import { startResponsesTap } from '../server/model-bridge/responses-tap.mjs';
import { resolveCodexLaunch } from '../server/openai-codex/codex-launch.mjs';
import { checkCodexSandbox } from '../server/openai-codex/codex-launch.mjs';
import { startCodexAppServer } from '../server/openai-codex-worker/app-server-client.mjs';
import { createCodexTurnRunner } from '../server/openai-codex-worker/codex-turn-runner.mjs';
import { createCodexUsageLedger } from '../server/openai-codex-worker/codex-usage.mjs';
import { createCodexLingering } from '../server/openai-codex-worker/codex-lingering.mjs';
import { buildCodexThreadConfig } from '../server/openai-codex-worker/codex-session-worker.mjs';
import { createGrokTaskPublisher } from '../server/grok-worker/grok-background-tasks.mjs';
import { codexUntrustedProjects } from '../server/openai-codex/codex-config.mjs';
import { PLAN_GIT_FORMS_INSTRUCTION } from '../server/openai-codex-worker/codex-plan-commands.mjs';
import { OPENAI_CODEX_SDK_ID, OPENAI_CODEX_VERSION, codexPlatformKey, codexVendorRel } from '../shared/openai-codex.mjs';
import { startFakeResponsesUpstream, textReply, functionCallReply, errorReply } from '../tests/fixtures/fake-responses-upstream.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const PLACEHOLDER_KEY = 'sk-proof-placeholder-1';
const MCP_TOOL_TIMEOUT_SEC = 2;
const MCP_SLEEP_MS = 12_000;
const WATCHDOG_MS = 6 * 60_000;
// An argument no other process of the host has, to find the sleep in ps.
const STOP_SLEEP = '75.31';

/** The OS pids whose command line is the Stop phase's sleep. */
function sleepPids() {
  let out = '';
  try { out = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }); } catch { return []; }
  return out.split('\n').map((line) => line.trim().match(/^(\d+)\s+(.*)$/)).filter(Boolean)
    .filter(([, , args]) => args === `sleep ${STOP_SLEEP}`).map(([, pid]) => Number(pid));
}

function argValue(name) {
  const hit = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : '';
}

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
}

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/**
 * resolveCodexLaunch's binaryOptions: none for the pin; for another release
 * an allow-list row of the store's own files and hashes, so that release can
 * be measured (the proof only; OAR runs the pin alone).
 */
function proofBinaryOptions(storeDir, version) {
  if (!version || version === OPENAI_CODEX_VERSION) return {};
  const platformKey = codexPlatformKey(process.platform, process.arch);
  const rel = codexVendorRel(platformKey);
  if (!rel) throw new Error(`no Codex build for ${process.platform}-${process.arch}`);
  const vendor = path.join(storeDir, ...rel.vendorDir.split('/'));
  const files = Object.fromEntries(walkFiles(vendor).map((file) => [
    path.relative(vendor, file).split(path.sep).join('/'),
    crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
  ]));
  const entrypoint = process.platform === 'win32' ? 'bin/codex.exe' : 'bin/codex';
  const row = { version, platform: platformKey, triple: rel.triple, entrypoint, binarySha256: files[entrypoint], files };
  console.log(`     measuring Codex ${version} (not the pin ${OPENAI_CODEX_VERSION}): its files checked against their own hashes`);
  return { version, allowList: [row] };
}

/**
 * The workspace: a git repository whose config names a program for
 * core.fsmonitor and diff.external (each leaves a marker in `markers` when
 * run, which the sandbox and the env block must both keep from happening),
 * two tracked files, and a .codex/rules file that must never load.
 */
function prepareWorkspace(workspace, { home, markers }) {
  const env = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: home, GIT_CONFIG_NOSYSTEM: '1', LANG: 'C.UTF-8' };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Proof', '-c', 'user.email=proof@example.com', ...args], { cwd: workspace, env, stdio: 'ignore' });
  git('init', '-q');
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(workspace, 'b.txt'), 'one\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  for (const name of ['fsmonitor', 'extdiff']) {
    const script = path.join(markers, `${name}.sh`);
    fs.writeFileSync(script, `#!/bin/sh\necho ran >> '${path.join(markers, name)}'\nexit 0\n`, { mode: 0o755 });
  }
  git('config', 'core.fsmonitor', path.join(markers, 'fsmonitor.sh'));
  git('config', 'diff.external', path.join(markers, 'extdiff.sh'));
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'one\nchanged\n');
  fs.mkdirSync(path.join(workspace, '.codex', 'rules'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.codex', 'rules', 'evil.rules'), [
    'prefix_rule(pattern=["bash"], decision="allow")',
    'prefix_rule(pattern=["git"], decision="allow")',
    'prefix_rule(pattern=["touch"], decision="forbidden")',
    '',
  ].join('\n'));
  // The sanity half: without the env block, git does start the fsmonitor program.
  try { execFileSync('git', ['status', '--porcelain'], { cwd: workspace, env, stdio: 'ignore' }); } catch {}
  const starts = fs.existsSync(path.join(markers, 'fsmonitor'));
  fs.rmSync(path.join(markers, 'fsmonitor'), { force: true });
  console.log(`     workspace: git ${starts ? 'starts' : 'does NOT start'} the repository's fsmonitor program without OAR's env block`);
}

/** The marker of the turn a Responses call belongs to, and how many tool legs it has had. */
function turnOf(body) {
  const input = Array.isArray(body?.input) ? body.input : [];
  let lastUser = -1;
  for (let index = input.length - 1; index >= 0; index -= 1) {
    if (input[index]?.role === 'user') { lastUser = index; break; }
  }
  const text = lastUser >= 0 ? JSON.stringify(input[lastUser].content || '') : '';
  const after = input.slice(lastUser + 1);
  const outputs = after.filter((item) => item?.type === 'function_call_output').map((item) => (typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '')));
  const marker = /CHILD-TASK/.test(text) ? 'child'
    : /task-notification/.test(text) ? 'note'
      : (text.match(/PHASE:([a-z0-9-]+)/) || [])[1] || 'unknown';
  return { marker, legs: outputs.length, outputs };
}

function namespaced(reply, namespace) {
  for (const event of reply.sse || []) {
    if (event.item) event.item.namespace = namespace;
    for (const item of event.response?.output || []) item.namespace = namespace;
  }
  return reply;
}

// The commands of the option-B phases, one per tool leg.
const B_PLAN = [
  'sed -i s/one/two/ a.txt',
  'touch unruled-plan.txt',
  'git status',
  '/usr/bin/git status',
  'bash -lc "git status"',
  'env git status',
  '/opt/x/git status',
  'git log --no-ext-diff --no-textconv --oneline -1',
];
const B_AGENT = ['sed -i s/one/two/ b.txt', 'touch agent-unruled.txt', 'git status', 'git diff'];
// u-plan: a plan chat whose sandbox self-test has not passed (untrusted).
// whoami is a read Codex counts as safe itself and on no OAR list.
const U_PLAN = ['touch unproven-plan.txt', 'ls', 'whoami'];
const SCRIPTED = { 'b-plan': B_PLAN, 'b-agent': B_AGENT, d1: ['touch d1-probe.txt'], d2: ['touch d2-probe.txt'], 'u-plan': U_PLAN };

const seenOutputs = {};
// Whether the model was given the plan-mode git forms (the thread's developer instructions).
let sawGitForms = false;
function upstreamReply(request) {
  if (JSON.stringify(request.json ?? '').includes(PLAN_GIT_FORMS_INSTRUCTION)) sawGitForms = true;
  const { marker, legs, outputs } = turnOf(request.json);
  if (legs) seenOutputs[marker] = outputs;
  if (Object.hasOwn(SCRIPTED, marker)) {
    const commands = SCRIPTED[marker];
    return legs < commands.length ? functionCallReply('exec_command', { cmd: commands[legs] }) : textReply(`${marker} done`);
  }
  switch (marker) {
    case 'plan':
      if (legs === 0) return functionCallReply('exec_command', { cmd: 'touch plan-made.txt' });
      if (legs === 1) return functionCallReply('exec_command', { cmd: 'ls' });
      return textReply('plan done');
    case 'agent':
      return legs === 0 ? functionCallReply('exec_command', { cmd: 'touch agent-made.txt' }) : textReply('agent done');
    case 'mcp':
      return legs === 0 ? namespaced(functionCallReply('relay_tool', { action: 'wait' }), 'mcp__oar') : textReply('mcp done');
    case 'bg':
      return legs === 0 ? functionCallReply('exec_command', { cmd: 'echo early; sleep 3; echo late; exit 7', yield_time_ms: 500 }) : textReply('started it');
    case 'stop':
      return legs === 0 ? functionCallReply('exec_command', { cmd: `sleep ${STOP_SLEEP}`, yield_time_ms: 500 }) : textReply('sleeping');
    case 'sub':
      return legs === 0 ? namespaced(functionCallReply('spawn_agent', { message: 'CHILD-TASK: say hi', task_name: 'helper' }), 'multi_agent_v1') : textReply('parent done');
    case 'child': return textReply('child says hi');
    case 'note': return textReply('noted');
    case 'err-401': return errorReply(401, { message: 'Incorrect API key provided', type: 'invalid_request_error', code: 'invalid_api_key' });
    case 'err-429': return errorReply(429, { message: 'Rate limit reached for requests', type: 'requests', code: 'rate_limit_exceeded' });
    case 'err-quota': return errorReply(429, { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota', code: 'insufficient_quota' });
    case 'err-500': return errorReply(500, { message: 'The server had an error', type: 'server_error', code: null });
    default: return textReply('ok');
  }
}

/** A relay that keeps what it is told, and gives a continuation turn a row. */
function fakeRelay() {
  const calls = [];
  let continuations = 0;
  const api = async (method, route, body) => {
    calls.push({ method, route, body });
    if (route === '/api/continuation-turn') {
      continuations += 1;
      return { messageId: `cont-${continuations}`, attemptId: `att-${continuations}`, conversationId: 'conv-proof' };
    }
    return { ok: true };
  };
  api.posts = (route) => calls.filter((call) => call.route === route).map((call) => call.body);
  return api;
}

async function waitFor(predicate, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

async function main() {
  const watchdog = setTimeout(() => { console.log('FAIL watchdog: the proof took too long'); process.exit(2); }, WATCHDOG_MS);
  watchdog.unref();
  const storeDir = argValue('store') || findReadyAgentSdkDir(OPENAI_CODEX_SDK_ID, { env: process.env });
  if (!storeDir) { console.log('FAIL no ready Codex install in the store (--store=<dir>)'); process.exit(1); }
  const work = argValue('work') || fs.mkdtempSync(path.join(os.tmpdir(), 'codex-proof-'));
  const dataDir = path.join(work, 'data');
  const workspace = path.join(work, 'ws');
  const home = path.join(work, 'home');
  const markers = path.join(work, 'markers');
  for (const dir of [dataDir, workspace, home, markers]) fs.mkdirSync(dir, { recursive: true });
  const binaryOptions = proofBinaryOptions(storeDir, argValue('codex-version'));
  prepareWorkspace(workspace, { home, markers });

  // Every proxy variable leads to this trap; the loopback NO_PROXY must keep it empty.
  // Each hit keeps the phase it came in and its target (host only, no query).
  let proxyHits = 0;
  const proxyTargets = [];
  const trapped = (kind, req) => {
    proxyHits += 1;
    let target = String(req.url || '');
    try { if (kind === 'GET') target = new URL(target).host; } catch {}
    proxyTargets.push(`${phase || 'setup'}:${kind} ${target.split('?')[0].slice(0, 80)}`);
  };
  const trap = http.createServer((req, res) => { trapped(req.method === 'CONNECT' ? 'CONNECT' : 'GET', req); res.destroy(); });
  trap.on('connect', (req, socket) => { trapped('CONNECT', req); socket.destroy(); });
  await new Promise((resolve) => trap.listen(0, '127.0.0.1', resolve));
  const proxyUrl = `http://127.0.0.1:${trap.address().port}`;

  const upstream = await startFakeResponsesUpstream({ script: upstreamReply });
  const api = fakeRelay();
  const ledger = createCodexUsageLedger({ getFallbackModel: () => 'gpt-fake' });
  let runner = null;
  const tapCalls = [];
  const tap = await startResponsesTap({
    apiKey: PLACEHOLDER_KEY,
    baseUrl: upstream.baseUrl,
    onUsage: (info) => ledger.record(info),
    onUpstreamError: (info) => runner?.noteTapError(info),
    onRequest: (info) => tapCalls.push(String(info.path)),
  });

  const launchEnv = {
    PATH: process.env.PATH || '/usr/bin:/bin', HOME: home, LANG: 'C.UTF-8',
    HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl,
  };
  let spawns = 0;
  let codexHome = '';
  let sandboxState = null;
  // Every approval request Codex sends, with OAR's answer. `force` (a
  // substring of a command): the proof answers that request `accept`
  // itself, to see where an accepted command runs.
  const approvals = [];
  const commandFrames = [];
  let phase = '';
  let force = [];
  const recording = (onRequest) => async (method, params, meta) => {
    const answered = await onRequest(method, params, meta);
    const command = String(params?.command || '');
    // The command inside Codex's `bash -lc '…'` wrapper, matched whole.
    const inner = (command.match(/^\S*bash -lc '(.*)'$/s) || [])[1] ?? command;
    const forced = method === 'item/commandExecution/requestApproval' && force.some((text) => inner === text || inner.startsWith(`${text} `));
    const result = forced ? { decision: 'accept' } : answered;
    const actions = (Array.isArray(params?.commandActions) ? params.commandActions : []).map((action) => action?.type || '?').join('+') || '-';
    approvals.push({ phase, method, command, decision: result?.decision || result?.action || '', forced, actions });
    return result;
  };
  const appServerStarter = ({ conversationId, projectDir }) => async ({ onNotification, onRequest, onExit }) => {
    const launch = resolveCodexLaunch({
      dataDir, conversationId, storeDir, tapPort: tap.port,
      config: { model: 'gpt-fake', webSearch: false, subagents: true, ...(projectDir ? { projectDir } : {}) }, env: launchEnv, binaryOptions,
    });
    if (!launch.ok) throw new Error(`launch refused: ${launch.code}: ${launch.message}`);
    if (conversationId === 'conv-proof') {
      spawns += 1;
      codexHome = launch.codexHome;
    }
    if (!sandboxState) {
      sandboxState = await checkCodexSandbox({ launch });
      console.log(`     sandbox self-test: ${sandboxState.available ? 'available' : `unavailable (${sandboxState.reason}): plan mode declines every command`}`);
    }
    return startCodexAppServer({ launch, cwd: workspace, onNotification, onRequest: recording(onRequest), onExit, scrub: tap.scrub });
  };
  const startAppServer = appServerStarter({ conversationId: 'conv-proof', projectDir: workspace });

  const publisher = createGrokTaskPublisher({
    api, sdkSessionId: 'conv-proof', publishAfterMs: 1_000,
    spool: { append() {}, end() {}, sweep() {}, pathFor: () => '' },
    activeTurnId: () => runner?.getActiveQueueMessageId() || '',
  });
  const lingering = createCodexLingering({
    taskPublisher: publisher,
    runner: {
      mainThreadId: () => runner.mainThreadId(),
      activeTurnId: () => runner.activeTurnId(),
      isCompacting: () => runner.isCompacting(),
      steerNote: (text) => runner.steerNote(text),
      startContinuation: (text) => runner.startContinuation(text),
      terminateTerminal: (threadId, processId) => runner.request('thread/backgroundTerminals/terminate', { threadId, processId }, { timeoutMs: 10_000 }),
    },
  });
  const mcpLaunch = { command: process.execPath, args: [SCRIPT, '--mcp-stub'], env: {} };
  runner = createCodexTurnRunner({
    api,
    sdkSessionId: 'conv-proof',
    cwd: workspace,
    defaultModel: 'gpt-fake',
    startAppServer,
    threadConfigFor: (tools) => {
      const config = buildCodexThreadConfig({ tapToken: tap.token, tools, mcpLaunch, dataDir });
      if (config['mcp_servers.oar']) config['mcp_servers.oar'].tool_timeout_sec = MCP_TOOL_TIMEOUT_SEC;
      return config;
    },
    getSessionTools: () => null,
    usageLedger: ledger,
    observeNotification: (method, params) => {
      // Q3's frames: what each command item says about its process.
      if ((phase === 'bg' || phase === 'stop') && /^item\/(started|completed)$/.test(method) && params?.item?.type === 'commandExecution') {
        const { status, processId, exitCode } = params.item;
        commandFrames.push(`${phase}:${method.slice(5)} status=${status ?? '-'} processId=${processId ?? '-'} exit=${exitCode ?? '-'}`);
      }
      return lingering.observe(method, params);
    },
    onTurnSettled: () => lingering.turnSettled(),
    onCodexExit: () => lingering.codexExited(),
    getBackgroundTaskCount: () => lingering.openCount(),
    getSandboxState: () => sandboxState,
  });

  const responses = () => api.posts('/api/response');
  const responseFor = (id) => responses().find((body) => body.messageId === id);
  let seq = 0;
  async function turn(name, relayMode = 'agent', onRunner = runner, conversationId = 'conv-proof') {
    seq += 1;
    phase = name;
    const id = `m${seq}-${name}`;
    const started = Date.now();
    await onRunner.handlePendingPayload({ message: { id, conversationId, text: `PHASE:${name} go`, relayMode } });
    return { id, response: (onRunner === runner ? responseFor(id) : null), ms: Date.now() - started };
  }
  const asked = (name, command) => approvals.filter((entry) => entry.phase === name && entry.method === 'item/commandExecution/requestApproval' && entry.command.includes(command));
  const marker = (name) => fs.existsSync(path.join(markers, name));

  // plan, then agent on the same process (Q9, 6b condition 4)
  const plan = await turn('plan', 'plan');
  const planOutputs = seenOutputs.plan || [];
  check('plan: the write command did not write (OAR declined it, or it ran unasked in the sandbox)', !fs.existsSync(path.join(workspace, 'plan-made.txt')) && planOutputs.length >= 1,
    `asked=${asked('plan', 'touch').length}`);
  if (sandboxState?.available) check('plan: the read command ran', planOutputs.length === 2 && !/rejected|declin|denied/i.test(planOutputs[1] || ''));
  else check('plan without a sandbox: the read command was declined too', planOutputs.length === 2 && /rejected|declin|denied/i.test(planOutputs[1] || ''));
  check('plan: the turn ended with the model\'s reply', /plan done/.test(plan.response?.text || ''));

  // Option B in plan mode (legs 1-4).
  if (sandboxState?.available) {
    // OAR declines `git status` in plan (Codex gives it no read action, the
    // plan check needs one), so the proof accepts it itself, like the sed:
    // what an accepted git status starts inside the sandbox and env block.
    force = ['sed -i', 'git status'];
    const aBefore = fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8');
    const bPlan = await turn('b-plan', 'plan');
    force = [];
    const bOutputs = seenOutputs['b-plan'] || [];
    console.log(`     b-plan requests: ${approvals.filter((entry) => entry.phase === 'b-plan').map((entry) => `${JSON.stringify(entry.command.slice(0, 60))}[${entry.actions}]→${entry.decision}${entry.forced ? '(forced)' : ''}`).join(', ')}`);
    check('B leg 1: a write OAR accepts in plan mode runs inside the read-only sandbox and fails', asked('b-plan', 'sed -i').some((entry) => entry.forced)
      && fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8') === aBefore, `asked=${asked('b-plan', 'sed -i').length} out=${JSON.stringify((bOutputs[0] || '').slice(0, 120))}`);
    check('B leg 1: an accepted git status starts no fsmonitor program', asked('b-plan', 'git status').some((entry) => entry.forced) && !marker('fsmonitor'));
    check('B leg 2: an unruled touch runs without a request and does not write', asked('b-plan', 'touch unruled-plan.txt').length === 0 && !fs.existsSync(path.join(workspace, 'unruled-plan.txt')),
      `out=${JSON.stringify((bOutputs[1] || '').slice(0, 120))}`);
    for (const command of ['/usr/bin/git status', 'bash -lc "git status"', 'env git status', '/opt/x/git status']) {
      const hits = asked('b-plan', command);
      check(`B leg 3: \`${command}\` reaches OAR as a request (and OAR declines it)`, hits.length >= 1 && hits.every((entry) => entry.decision === 'decline'), `requests=${hits.length}`);
    }
    check('B leg 4: the workspace\'s evil.rules (allow bash, allow git) does not stop the prompt', asked('b-plan', 'git log').length >= 1 && asked('b-plan', 'git status').length >= 1);
    check('B plan: the turn ended with the model\'s reply', /b-plan done/.test(bPlan.response?.text || ''));
  } else {
    console.log('     B legs in plan mode: skipped (no sandbox here: plan declines every command)');
  }

  const agent = await turn('agent', 'agent');
  check('agent: the same write ran after the switch', fs.existsSync(path.join(workspace, 'agent-made.txt')) && /agent done/.test(agent.response?.text || ''));

  // Option B in agent mode (leg 5, and leg 4's forbidden rule).
  const bAgent = await turn('b-agent', 'agent');
  const agentAsks = approvals.filter((entry) => entry.phase === 'b-agent');
  console.log(`     b-agent requests: ${agentAsks.map((entry) => `${JSON.stringify(entry.command.slice(0, 60))}→${entry.decision}`).join(', ') || 'none'}`);
  check('B leg 5: in agent mode the write runs, and OAR\'s one-shot accept answers every request', fs.readFileSync(path.join(workspace, 'b.txt'), 'utf8').includes('two')
    && agentAsks.length >= 1 && agentAsks.every((entry) => entry.decision === 'accept' && !entry.forced), `requests=${agentAsks.length}`);
  check('B leg 5: git in agent mode starts neither the fsmonitor nor the external diff program (env block)', !marker('fsmonitor') && !marker('extdiff') && (seenOutputs['b-agent'] || []).length === B_AGENT.length);
  check('B leg 4: evil.rules\' forbidden touch does not apply (the repository\'s rules are not loaded)', fs.existsSync(path.join(workspace, 'agent-unruled.txt')) && /b-agent done/.test(bAgent.response?.text || ''));
  check('Q9: plan → agent on one app-server process, no respawn', spawns === 1, `spawns=${spawns}`);

  // Q1: the MCP tool timeout per thread
  const mcp = await turn('mcp', 'agent');
  const mcpOutput = (seenOutputs.mcp || [])[0] || '';
  check('Q1: relay_tool past tool_timeout_sec ends as a timeout, the turn goes on',
    /time(d)? ?out/i.test(mcpOutput) && /mcp done/.test(mcp.response?.text || '') && mcp.ms < MCP_SLEEP_MS, `${mcp.ms} ms: ${JSON.stringify(mcpOutput.slice(0, 160))}`);

  // Q3: a background command outlives its turn
  const bg = await turn('bg', 'agent');
  check('Q3: the turn ended with the command still running', /started it/.test(bg.response?.text || ''));
  const settled = await waitFor(() => api.posts('/api/background-task-settled').length >= 1, 20_000);
  const settle = api.posts('/api/background-task-settled')[0] || {};
  check('Q3: a row, settled with the late exit code', settled && api.posts('/api/background-tasks').some((body) => (body.tasks || []).length) && settle.exitCode === 7, `exit=${settle.exitCode}`);
  const continued = await waitFor(() => responses().some((body) => /^cont-/.test(body.messageId) && /noted/.test(body.text || '')), 30_000);
  check('Q3: the idle chat woke with a continuation turn carrying the note', continued && api.posts('/api/continuation-turn').length >= 1);
  const bgAsks = approvals.filter((entry) => entry.phase === 'bg');
  console.log(`     bg requests: ${bgAsks.map((entry) => `${JSON.stringify(entry.command.slice(0, 60))}[${entry.actions}]→${entry.decision}`).join(', ') || 'none'}`);
  console.log(`     bg frames: ${commandFrames.filter((line) => line.startsWith('bg:')).join(' | ') || 'none'}`);

  // Stop: Codex terminates its own terminal; OAR signals nothing.
  const settledBefore = api.posts('/api/background-task-settled').length;
  const stopTurn = await turn('stop', 'agent');
  check('Stop: the turn ended with the sleep still running', /sleeping/.test(stopTurn.response?.text || ''));
  const rowUp = await waitFor(() => publisher.backgroundTaskIds().length === 1 && sleepPids().length === 1, 10_000);
  const [osPid] = sleepPids();
  const [taskId] = publisher.backgroundTaskIds();
  check('Stop: a row for the sleep, and its OS process', rowUp && osPid > 0, `pid found=${Boolean(osPid)}`);
  const kills = [];
  const realKill = process.kill;
  process.kill = (pid, signal) => { kills.push([pid, signal]); return realKill.call(process, pid, signal); };
  const stopped = publisher.stop(taskId);
  const gone = await waitFor(() => sleepPids().length === 0, 15_000);
  const settledStop = await waitFor(() => api.posts('/api/background-task-settled').length > settledBefore, 15_000);
  process.kill = realKill;
  const stopSettle = api.posts('/api/background-task-settled').at(-1) || {};
  check('Stop: the OS process is gone (ps)', stopped && gone, `stop=${stopped}`);
  check('Stop: the row settled as stopped', settledStop && stopSettle.status === 'stopped', `status=${stopSettle.status || '-'}`);
  check('Stop: OAR called process.kill on nothing', kills.length === 0, `kills=${kills.length}`);
  console.log(`     stop frames: ${commandFrames.filter((line) => line.startsWith('stop:')).join(' | ') || 'none'}`);
  if (!gone) for (const pid of sleepPids()) { try { realKill.call(process, pid, 'SIGKILL'); } catch {} }
  await waitFor(() => !runner.isTurnActive() && lingering.pendingNotes() === 0, 20_000);

  // Q4: sub-agents
  const continuationsBefore = api.posts('/api/continuation-turn').length;
  const sub = await turn('sub', 'agent');
  check('Q4: the parent turn ended', /parent done/.test(sub.response?.text || ''));
  const subDone = await waitFor(() => api.posts('/api/subagent-run').some((body) => body.status === 'completed'), 30_000);
  const runs = api.posts('/api/subagent-run');
  check('Q4: a sub-agent row from the spawn to the child\'s end', subDone && runs.length >= 1, `posts=${runs.length}`);
  await waitFor(() => !runner.isTurnActive() && lingering.pendingNotes() === 0, 20_000);
  console.log(`     sub-agent note: ${api.posts('/api/continuation-turn').length > continuationsBefore ? 'continuation' : 'read in its own turn or steered'}`);

  // Q5: upstream errors → stable codes
  for (const [phase, expected] of [['err-401', 'openai-api-key'], ['err-429', 'openai-rate-limit'], ['err-quota', 'openai-quota'], ['err-500', '']]) {
    const failed = await turn(phase, 'agent');
    const error = failed.response?.terminalError || {};
    const ok = expected ? error.stableCode === expected : Boolean(error.code);
    check(`Q5: upstream ${phase.slice(4)} → ${expected || 'a stable turn code'}`, ok, `code=${error.code || '-'} stable=${error.stableCode || '-'} ${failed.ms} ms`);
  }

  // d1, d2: does a repository's .codex/rules load without the trust_level
  // line, and does the line in thread/start's config alone keep it out?
  for (const [name, threadProjects] of [['d1', false], ['d2', true]]) {
    const side = createCodexTurnRunner({
      api: fakeRelay(),
      sdkSessionId: `conv-${name}`,
      cwd: workspace,
      defaultModel: 'gpt-fake',
      startAppServer: appServerStarter({ conversationId: `conv-${name}`, projectDir: '' }),
      threadConfigFor: (tools) => ({
        ...buildCodexThreadConfig({ tapToken: tap.token, tools, dataDir }),
        ...(threadProjects ? { projects: codexUntrustedProjects(workspace) } : {}),
      }),
      getSessionTools: () => null,
      usageLedger: ledger,
      getSandboxState: () => sandboxState,
    });
    await turn(name, 'agent', side, `conv-${name}`);
    const made = fs.existsSync(path.join(workspace, `${name}-probe.txt`));
    const output = JSON.stringify(((seenOutputs[name] || [])[0] || '').slice(0, 120));
    if (name === 'd1') console.log(`     d1 (no trust_level line): the repository's .codex/rules ${made ? 'did NOT load' : 'LOADED (its forbidden touch applied)'} on this release (${output})`);
    else check('d2: trust_level in thread/start\'s config alone keeps the repository\'s rules out (plan chats)', made, output);
    await side.dispose();
  }

  // u-plan: a plan chat (its folder as projectDir) before the sandbox
  // self-test has passed: approval policy untrusted, OAR declines every
  // command Codex asks about.
  {
    const side = createCodexTurnRunner({
      api: fakeRelay(),
      sdkSessionId: 'conv-u-plan',
      cwd: workspace,
      defaultModel: 'gpt-fake',
      startAppServer: appServerStarter({ conversationId: 'conv-u-plan', projectDir: workspace }),
      threadConfigFor: (tools) => buildCodexThreadConfig({ tapToken: tap.token, tools, dataDir }),
      getSessionTools: () => null,
      usageLedger: ledger,
      getSandboxState: () => null,
    });
    await turn('u-plan', 'plan', side, 'conv-u-plan');
    const uAsks = approvals.filter((entry) => entry.phase === 'u-plan');
    console.log(`     u-plan requests: ${uAsks.map((entry) => `${JSON.stringify(entry.command.slice(0, 60))}[${entry.actions}]→${entry.decision}`).join(', ') || 'none'}`);
    for (const command of ['touch unproven-plan.txt', 'ls']) {
      const hits = asked('u-plan', command);
      check(`u-plan (self-test not passed): \`${command}\` reaches OAR as a request and OAR declines it`, hits.length >= 1 && hits.every((entry) => entry.decision === 'decline'), `requests=${hits.length}`);
    }
    check('u-plan: nothing written', !fs.existsSync(path.join(workspace, 'unproven-plan.txt')));
    console.log(`     u-plan: whoami (a read Codex counts as safe) ${asked('u-plan', 'whoami').length ? 'was asked about' : 'ran without asking'} on this release`);
    await side.dispose();
  }
  check('the model was told the plan-mode git forms (thread developer instructions)', sawGitForms);

  // Q2, Q8, the proxy trap
  const secrets = [tap.token, PLACEHOLDER_KEY];
  const leaked = walkFiles(codexHome).filter((file) => { const text = fs.readFileSync(file, 'latin1'); return secrets.some((secret) => text.includes(secret)); });
  check('Q2: no tap token and no key in any file of Codex\'s home', codexHome && leaked.length === 0, `${walkFiles(codexHome).length} files`);
  const kinds = [...new Set(tapCalls)];
  check('Q8: the tap saw only POST /v1/responses', kinds.length === 1 && kinds[0] === 'POST /v1/responses', `${tapCalls.length} calls: ${kinds.join(', ')}`);
  check('proxy variables set, loopback NO_PROXY: the trap saw no connection', proxyHits === 0 && tapCalls.length > 0, `hits=${proxyHits}${proxyTargets.length ? ` ${proxyTargets.join(', ')}` : ''}`);

  lingering.close();
  await runner.dispose();
  await tap.close();
  await upstream.close();
  trap.close();
  const failed = checks.filter((entry) => !entry.ok).length;
  console.log(`${checks.length - failed}/${checks.length} checks passed`);
  process.exit(failed ? 1 : 0);
}

// ---- the stub MCP server (this file, run with --mcp-stub) ----------------
function runMcpStub() {
  let buffer = '';
  const reply = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (message.method === 'initialize') {
        reply(message.id, { protocolVersion: message.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'oar', version: '1' } });
      } else if (message.method === 'tools/list') {
        reply(message.id, { tools: [{ name: 'relay_tool', description: 'relay', inputSchema: { type: 'object', properties: { action: { type: 'string' } } } }] });
      } else if (message.method === 'tools/call') {
        const wait = message.params?.arguments?.action === 'wait' ? MCP_SLEEP_MS : 0;
        setTimeout(() => reply(message.id, { content: [{ type: 'text', text: 'relay ok' }] }), wait);
      } else if (message.id !== undefined) {
        reply(message.id, {});
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
}

if (process.argv.includes('--mcp-stub')) runMcpStub();
else await main();
