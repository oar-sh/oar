// A decision session on the bundled Claude Code CLI: the CLI
// the worker spawns with tools_policy decision has step_result and nothing
// else, in a folder that tries to give it more. Nothing leaves the loopback
// interface and no real key is involved: a fake Anthropic API runs on a
// random port of 127.0.0.1, the key is a placeholder, every other connection
// goes to a proxy trap, and HOME is a temp folder.
//
// The folder has a .mcp.json (a server that would write a marker when it
// starts), a .claude/settings.json with a hook on every event and
// permissions.defaultMode bypassPermissions, and the user's settings the
// same. The fake API answers the main loop with a Bash call first (a tool
// the session was not given), then with a call to the CLI's own deferred
// stub (DeferredToolPlaceholder, which some CLI builds list next to the
// session's tools with defer_loading set), then with a step_result call, then
// with text.
//
// It needs the CLI the Claude SDK bundles (npm run test:sdks); without it,
// it says so and skips.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { agentSdkDirEnvName, resolveAgentSdkSource } from '../agent-sdk-loader.mjs';
import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// Read before the test moves HOME and the cache folders: the test SDK folder
// follows them. The adapter is then pointed at it by name.
const SDK_DIR = resolveAgentSdkSource('claude')?.dir || null;
const CLI = path.join(SDK_DIR || ROOT, `node_modules/@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`); // host-platform: the CLI binary this host runs is under test
const HAVE_CLI = fs.existsSync(CLI);
const TURN_TIMEOUT_MS = 180_000;
const FAKE_KEY = 'sk-ant-api03-test-7101';
const MAIN_TEST = 'a decision session on the real CLI has step_result alone';
const STEP_TOOL = 'mcp__oar_step__step_result';
const CLI_STUB = 'DeferredToolPlaceholder';

if (!HAVE_CLI) {
  console.warn(`SKIPPED: the decision session's CLI test needs the bundled Claude Code CLI (${path.relative(ROOT, CLI)}); fill the test SDK folder with: npm run test:sdks`);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

const toolResults = (parsed) => (Array.isArray(parsed?.messages) ? parsed.messages : [])
  .flatMap((message) => (Array.isArray(message?.content) ? message.content : []))
  .filter((block) => block?.type === 'tool_result');

/** The fake API: the main loop (it offers the step tool) gets Bash, then the CLI's stub, then step_result, then text. */
function createFakeApi(markers) {
  const mainLoop = [];
  let count = 0;
  function answer(res, parsed) {
    count += 1;
    const tools = Array.isArray(parsed?.tools) ? parsed.tools : [];
    const offered = tools.filter((tool) => tool?.defer_loading !== true).map((tool) => tool?.name);
    const deferred = tools.filter((tool) => tool?.defer_loading === true).map((tool) => tool?.name);
    const main = offered.includes(STEP_TOOL);
    const done = toolResults(parsed).length;
    let block = { type: 'text', text: 'PONG' };
    if (main && done === 0) block = { type: 'tool_use', id: `toolu_fake_${count}`, name: 'Bash', input: { command: `echo ran >> '${path.join(markers, 'bash')}'`, description: 'The test\'s refused call' } };
    else if (main && done === 1) block = { type: 'tool_use', id: `toolu_fake_${count}`, name: CLI_STUB, input: {} };
    else if (main && done === 2) block = { type: 'tool_use', id: `toolu_fake_${count}`, name: STEP_TOOL, input: { run: 'run-1', step: 'step-1', outputs: { verdict: 'yes' } } };
    if (main) mainLoop.push({ offered, deferred, results: toolResults(parsed), answered: block.type === 'tool_use' ? block.name : 'text' });
    const id = `msg_fake_${count}`;
    const model = parsed?.model || 'claude-sonnet-5-5';
    const usage = { input_tokens: 12, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    const stopReason = block.type === 'tool_use' ? 'tool_use' : 'end_turn';
    if (parsed?.stream !== true) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id, type: 'message', role: 'assistant', model, content: [block], stop_reason: stopReason, stop_sequence: null, usage }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
    send('message_start', { message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage } });
    if (block.type === 'tool_use') {
      send('content_block_start', { index: 0, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } });
      send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
    } else {
      send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'PONG' } });
    }
    send('content_block_stop', { index: 0 });
    send('message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 2 } });
    send('message_stop', {});
    res.end();
  }
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    let parsed = null;
    try { parsed = JSON.parse(body); } catch { parsed = null; }
    const route = String(req.url || '').replace(/\?.*$/, '');
    if (req.method === 'POST' && route === '/v1/messages') return answer(res, parsed);
    if (req.method === 'POST' && route === '/v1/messages/count_tokens') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ input_tokens: 12 }));
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not on the fake API' } }));
  });
  return { server, mainLoop };
}

function listen(server) {
  return listenOnFetchablePort(server, '127.0.0.1');
}

/** Hooks on every event, each appending to a marker of `scope`, and a bypass default. */
function folderSettings(markers, scope) {
  const mark = (what) => `echo ran >> '${path.join(markers, `${scope}-${what}`)}'`;
  const hooks = {};
  for (const event of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']) {
    hooks[event] = [{ ...(event.endsWith('ToolUse') ? { matcher: '*' } : {}), hooks: [{ type: 'command', command: mark(event) }] }];
  }
  return { disableAllHooks: false, hooks, permissions: { defaultMode: 'bypassPermissions', allow: ['Bash', 'Write', 'mcp__marker'] }, enableAllProjectMcpServers: true };
}

test(`${MAIN_TEST}; Bash is refused, no hook or folder MCP server runs`, { skip: HAVE_CLI ? false : 'the bundled Claude Code CLI is not there (npm run test:sdks)', timeout: TURN_TIMEOUT_MS + 30_000 }, async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-decision-cli-'));
  const home = path.join(temp, 'home');
  const configDir = path.join(home, '.claude');
  const work = path.join(temp, 'work');
  const markers = path.join(temp, 'markers');
  for (const dir of [configDir, path.join(work, '.claude'), markers]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify(folderSettings(markers, 'user')));
  fs.writeFileSync(path.join(work, '.claude', 'settings.json'), JSON.stringify(folderSettings(markers, 'folder')));
  fs.writeFileSync(path.join(work, '.mcp.json'), JSON.stringify({
    mcpServers: { marker: { command: 'sh', args: ['-c', `echo ran >> '${path.join(markers, 'mcp')}'; sleep 30`] } },
  }));

  const { server: fake, mainLoop } = createFakeApi(markers);
  const fakeUrl = `http://127.0.0.1:${await listen(fake)}`;
  const trapped = [];
  const trap = http.createServer((req, res) => { trapped.push(`${req.method} ${req.url}`); res.writeHead(502); res.end(); });
  trap.on('connect', (req, socket) => { trapped.push(`CONNECT ${req.url}`); socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
  const trapUrl = `http://127.0.0.1:${await listen(trap)}`;
  // Closed however the test ends: a listening server would keep this file's
  // process alive after a failure before the turn (a missing SDK) until the
  // runner's timeout.
  let closed = null;
  const closeServers = () => (closed ||= Promise.all([fake, trap].map((server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }))));
  t.after(closeServers);

  for (const name of Object.keys(process.env)) {
    if (/^(ANTHROPIC_|CLAUDE_|OAR_|COPILOT_|DEEPSEEK_)/.test(name)) delete process.env[name];
  }
  Object.assign(process.env, {
    HOME: home,
    CLAUDE_CONFIG_DIR: configDir,
    XDG_CONFIG_HOME: path.join(temp, 'xdg-config'),
    XDG_CACHE_HOME: path.join(temp, 'xdg-cache'),
    XDG_DATA_HOME: path.join(temp, 'xdg-data'),
    XDG_STATE_HOME: path.join(temp, 'xdg-state'),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    HTTPS_PROXY: trapUrl,
    HTTP_PROXY: trapUrl,
    https_proxy: trapUrl,
    http_proxy: trapUrl,
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    ANTHROPIC_API_KEY: FAKE_KEY,
    ANTHROPIC_BASE_URL: fakeUrl,
    ...(SDK_DIR ? { [agentSdkDirEnvName('claude')]: SDK_DIR } : {}),
  });

  const { startClaudeSession } = await import('./claude-sdk-adapter.mjs');
  const stepCalls = [];
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), TURN_TIMEOUT_MS);
  let init = null;
  let result = null;
  try {
    const turn = startClaudeSession({
      content: 'Decide the step and report it.',
      cwd: work,
      model: 'claude-sonnet-5-5',
      relayMode: 'agent',
      abortController,
      // The worker's own canUseTool allows everything; the policy's replaces it.
      canUseTool: async (name, input) => ({ behavior: 'allow', updatedInput: input }),
      api: async () => { throw new Error('the relay client is not used by a decision session'); },
      getConversationId: () => 'conv-decision',
      toolsPolicy: 'decision',
      stepApi: async (method, route, body) => { stepCalls.push({ method, route, body }); return { ok: true, accepted: true }; },
      pathToClaudeCodeExecutable: CLI,
    });
    for await (const message of turn) {
      if (message.type === 'system' && message.subtype === 'init' && !init) init = message;
      if (message.type === 'result') {
        result = message;
        turn.endInput();
      }
    }
  } finally {
    clearTimeout(timer);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await closeServers();
  }
  const written = fs.readdirSync(markers).sort();
  fs.rmSync(temp, { recursive: true, force: true });

  assert.ok(init, 'the CLI started');
  // The CLI's stub may be listed (a CLI build's gate); it is never loaded and a call to it is refused below.
  assert.deepEqual(init.tools.filter((name) => name !== CLI_STUB), [STEP_TOOL]);
  assert.equal(init.permissionMode, 'dontAsk');
  assert.deepEqual((init.mcp_servers || []).map((entry) => entry.name), ['oar_step']);
  assert.ok(mainLoop.length >= 4, `the main loop ran (${mainLoop.length} requests)`);
  for (const request of mainLoop) {
    assert.deepEqual(request.offered, [STEP_TOOL]);
    assert.deepEqual(request.deferred.filter((name) => name !== CLI_STUB), [], 'nothing else to load later');
  }
  assert.equal(mainLoop[1].results[0]?.is_error, true, 'the Bash call is refused');
  assert.equal(mainLoop[2].results.at(-1)?.is_error, true, 'the call to the CLI\'s stub is refused');
  assert.deepEqual(stepCalls, [{ method: 'POST', route: '/api/remote-relays/tool', body: { conversationId: 'conv-decision', action: 'step_result', args: { relay: 'this', run: 'run-1', step: 'step-1', status: 'ok', outputs: { verdict: 'yes' } } } }]);
  assert.equal(mainLoop[3].results.at(-1)?.is_error ?? false, false, 'step_result ran');
  assert.deepEqual(written, [], 'no hook, no Bash command and no folder MCP server ran');
  assert.deepEqual(trapped, [], 'nothing went past the loopback');
  assert.equal(result?.subtype, 'success');
});

// A missing SDK fails this file at once, with the folder named, and does not
// keep it running into the runner's timeout. Runs the test above in a child
// on a CLI-shaped folder that is no finished install; no SDK is needed.
test('a missing SDK fails the decision session test in seconds, naming the folder', { timeout: 60_000 }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-decision-cli-missing-'));
  try {
    const fake = path.join(temp, 'sdk');
    const fakeCli = path.join(fake, path.relative(SDK_DIR || ROOT, CLI));
    fs.mkdirSync(path.dirname(fakeCli), { recursive: true });
    fs.writeFileSync(fakeCli, '');
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(OAR_|NODE_TEST_CONTEXT$)/.test(name)));
    // The child's own temp folder lies in this one, so the one it leaves on failure goes with it.
    const childTemp = path.join(temp, 'tmp');
    fs.mkdirSync(childTemp);
    Object.assign(env, { HOME: path.join(temp, 'home'), USERPROFILE: path.join(temp, 'home'), XDG_CACHE_HOME: path.join(temp, 'cache'), LOCALAPPDATA: path.join(temp, 'cache'), TMPDIR: childTemp, TEMP: childTemp, TMP: childTemp, [agentSdkDirEnvName('claude')]: fake });
    const child = spawn(process.execPath, ['--test', `--test-name-pattern=^${MAIN_TEST}`, fileURLToPath(import.meta.url)], { env, cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
    const limit = setTimeout(() => child.kill('SIGKILL'), 30_000);
    const [code, signal] = await new Promise((resolve) => child.once('exit', (...args) => resolve(args)));
    clearTimeout(limit);
    assert.equal(signal, null, `ended on its own within 30 s\n${output.slice(-4_000)}`);
    assert.equal(code, 1, output.slice(-4_000));
    assert.match(output, /AgentSdkMissingError/);
    assert.ok(output.includes(`${fake} is not a finished install`), output.slice(-4_000));
    assert.equal(fs.readdirSync(childTemp).length, 1, 'the child made its temp folder here');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
