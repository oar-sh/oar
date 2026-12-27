#!/usr/bin/env node
// A proof on the pinned Codex build (@openai/codex, OAR's agent-SDK store)
// for the openai-codex worker (server/openai-codex-worker/): the real
// `codex app-server`, the real Responses tap and the worker's own turn
// runner, approval policy and lingering, against a fake Responses endpoint
// on the loopback interface. No real key is involved (the tap holds a
// placeholder) and nothing leaves the loopback interface: every proxy
// variable points at a trap that counts connections, which must stay at 0.
//
//   nice -n 19 node scripts/codex-fake-upstream-proof.mjs [--store=<dir>] [--work=<dir>]
//
// --store: the Codex install (default: the ready one of the agent-SDK store).
// --work: where the data dir and the workspace go (default: a new dir under
//   the OS temp dir, which TMPDIR moves).
//
// One app-server process for all of it, the turns in this order:
//   plan     plan mode: a write command is declined by OAR, a read command
//            runs. OAR's allow-list is the boundary: a command OAR accepts
//            under `untrusted` runs outside Codex's sandbox. (Where the
//            sandbox self-test fails, every command is declined and the
//            plan checks say so.)
//   agent    the same process in agent mode: the same write runs (a mode
//            switch per turn, no respawn).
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
import { OPENAI_CODEX_SDK_ID } from '../shared/openai-codex.mjs';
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

const seenOutputs = {};
function upstreamReply(request) {
  const { marker, legs, outputs } = turnOf(request.json);
  if (legs) seenOutputs[marker] = outputs;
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
  for (const dir of [dataDir, workspace, home]) fs.mkdirSync(dir, { recursive: true });

  // Every proxy variable leads to this trap; the loopback NO_PROXY must keep it empty.
  let proxyHits = 0;
  const trap = http.createServer((req, res) => { proxyHits += 1; res.destroy(); });
  trap.on('connect', (req, socket) => { proxyHits += 1; socket.destroy(); });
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
  async function startAppServer({ onNotification, onRequest, onExit, signal }) {
    const launch = resolveCodexLaunch({
      dataDir, conversationId: 'conv-proof', storeDir, tapPort: tap.port,
      config: { model: 'gpt-fake', webSearch: false, subagents: true }, env: launchEnv,
    });
    if (!launch.ok) throw new Error(`launch refused: ${launch.code}`);
    spawns += 1;
    codexHome = launch.codexHome;
    if (!sandboxState) {
      sandboxState = await checkCodexSandbox({ launch });
      console.log(`     sandbox self-test: ${sandboxState.available ? 'available' : `unavailable (${sandboxState.reason}): plan mode declines every command`}`);
    }
    return startCodexAppServer({ launch, cwd: workspace, onNotification, onRequest, onExit, scrub: tap.scrub });
  }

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
    observeNotification: (method, params) => lingering.observe(method, params),
    onTurnSettled: () => lingering.turnSettled(),
    onCodexExit: () => lingering.codexExited(),
    getBackgroundTaskCount: () => lingering.openCount(),
    getSandboxState: () => sandboxState,
  });

  const responses = () => api.posts('/api/response');
  const responseFor = (id) => responses().find((body) => body.messageId === id);
  let seq = 0;
  async function turn(phase, relayMode = 'agent') {
    seq += 1;
    const id = `m${seq}-${phase}`;
    const started = Date.now();
    await runner.handlePendingPayload({ message: { id, conversationId: 'conv-proof', text: `PHASE:${phase} go`, relayMode } });
    return { id, response: responseFor(id), ms: Date.now() - started };
  }

  // plan, then agent on the same process (Q9, 6b condition 4)
  const plan = await turn('plan', 'plan');
  const planOutputs = seenOutputs.plan || [];
  check('plan: OAR declined the write command, the file was not made', !fs.existsSync(path.join(workspace, 'plan-made.txt')) && /rejected|declin|denied/i.test(planOutputs[0] || ''));
  if (sandboxState?.available) check('plan: the read command ran', planOutputs.length === 2 && !/rejected|declin|denied/i.test(planOutputs[1] || ''));
  else check('plan without a sandbox: the read command was declined too', planOutputs.length === 2 && /rejected|declin|denied/i.test(planOutputs[1] || ''));
  check('plan: the turn ended with the model\'s reply', /plan done/.test(plan.response?.text || ''));
  const agent = await turn('agent', 'agent');
  check('agent: the same write ran after the switch', fs.existsSync(path.join(workspace, 'agent-made.txt')) && /agent done/.test(agent.response?.text || ''));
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

  // Q2, Q8, the proxy trap
  const secrets = [tap.token, PLACEHOLDER_KEY];
  const leaked = walkFiles(codexHome).filter((file) => { const text = fs.readFileSync(file, 'latin1'); return secrets.some((secret) => text.includes(secret)); });
  check('Q2: no tap token and no key in any file of Codex\'s home', codexHome && leaked.length === 0, `${walkFiles(codexHome).length} files`);
  const kinds = [...new Set(tapCalls)];
  check('Q8: the tap saw only POST /v1/responses', kinds.length === 1 && kinds[0] === 'POST /v1/responses', `${tapCalls.length} calls: ${kinds.join(', ')}`);
  check('proxy variables set, loopback NO_PROXY: the trap saw no connection', proxyHits === 0 && tapCalls.length > 0, `hits=${proxyHits}`);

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
