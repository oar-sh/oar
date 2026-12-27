#!/usr/bin/env node
// A fake `agy acp` for the gemini-plan worker tests: ACP v1 JSON-RPC over
// stdio, answering from scripted scenarios shaped like agy 1.5.24's recorded
// transcripts (ids rewritten, paths under /home/dev/work). No network, no
// login, no real agy.
//
// FAKE_AGY_SCENARIO  plain | steer | steer-reject | steer-exit |
//                    steer-error-last | permission |
//                    cancel-permission | permission-after-cancel |
//                    cancel-hang | load-replay | load-not-found | slow-load |
//                    auth-required | prompt-auth | prompt-quota | version-mismatch |
//                    exit-mid-turn | exit-after-turn | unknown-kind |
//                    no-compact | stderr-token | stderr-long |
//                    linger (after the turn, two frames outside it, the
//                    second FAKE_AGY_LINGER_GAP_MS after the first; default 120) |
//                    tool-calls (asks FAKE_AGY_TOOL_CALLS one by one; lists
//                    the modes default and plan)
// FAKE_AGY_LOG       a file each received frame is appended to (JSON lines),
//                    with a first line naming argv and the env the fake saw
// FAKE_AGY_VERSION   agentInfo.version (default 9.9.9, a made-up build)
// scenario sigill: prints agy's missing-CPU-feature line and dies of SIGILL
// scenario fable-default: agy's model list holds a model that needs
//                    telemetry, and it is agy's current one
// scenario fable-opaque: the list also holds such a model under an opaque
//                    id, named for it only (MODEL_PLACEHOLDER_M26, "Claude
//                    Fable 5"); fable-opaque-default: and it is agy's current one
// FAKE_AGY_TOOL_CALLS  tool-calls: a JSON list of ACP toolCall objects, each
//                    asked as a session/request_permission in turn; the reply
//                    text lists each answer (`<toolCallId>=<optionId|cancelled>`)
import fs from 'node:fs';
import readline from 'node:readline';

const scenario = String(process.env.FAKE_AGY_SCENARIO || 'plain');
const logFile = String(process.env.FAKE_AGY_LOG || '');
const version = String(process.env.FAKE_AGY_VERSION || (scenario === 'version-mismatch' ? '9.9.8' : '9.9.9'));
const SESSION = 'sess-fake-0001';
if (scenario === 'sigill') {
  process.stderr.write('FATAL ERROR: This binary was compiled with pclmul enabled, but this feature is not available on this processor (go/sigill-fail-fast).\n', () => {
    process.kill(process.pid, 'SIGILL');
  });
}

function log(entry) {
  if (logFile) fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
}

log({
  start: true,
  argv: process.argv.slice(2),
  env: {
    AGY_CLI_DISABLE_AUTO_UPDATE: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
    names: Object.keys(process.env).filter((name) => /^(GEMINI_|GOOGLE_|AGY_|CLOUDSDK_|OAR_AGENT_TOKEN)/i.test(name)).sort(),
    // Every name (no value), for the env tests.
    all: Object.keys(process.env).sort(),
  },
});

function send(frame) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
}
const result = (id, value) => send({ id, result: value });
const error = (id, code, message) => send({ id, error: { code, message } });
const update = (value, sessionId = SESSION) => send({ method: 'session/update', params: { sessionId, update: value } });
const text = (chunk) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } });
const usage = (n) => ({ inputTokens: n, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 2, totalTokens: n + 12 });

const MODELS = {
  availableModels: [
    { modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' },
    { modelId: 'gemini-helium-high', name: 'Gemini Helium (High)' },
    { modelId: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
  ],
  currentModelId: 'gemini-helium-high',
};

let nextAgentRequestId = 9000;
const waitingAnswers = new Map();
const PERMISSION_OPTIONS = [
  { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
];
function askPermission(toolCallId, onAnswer, toolCall = null, options = PERMISSION_OPTIONS) {
  const id = nextAgentRequestId++;
  waitingAnswers.set(id, onAnswer);
  send({
    id,
    method: 'session/request_permission',
    params: {
      sessionId: SESSION,
      toolCall: toolCall || { toolCallId, name: 'mcp_oar_relay_tool', kind: 'other', title: 'mcp_oar_relay_tool', rawInput: { action: 'list_relays' } },
      options,
    },
  });
}

function toolCallsList() {
  try {
    const list = JSON.parse(String(process.env.FAKE_AGY_TOOL_CALLS || '[]'));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

// tool-calls: each call is announced, asked, and settled by its answer.
function askToolCalls(entry) {
  const calls = toolCallsList();
  const answers = [];
  const next = (index) => {
    if (index >= calls.length) {
      text(answers.join(' '));
      finishPrompt(entry, 'end_turn', 400);
      return;
    }
    const { options, ...call } = calls[index];
    const toolCallId = String(call.toolCallId || `tool-call-${index}`);
    update({ sessionUpdate: 'tool_call', toolCallId, title: call.title || call.name || '', kind: call.kind || 'other', status: 'pending', rawInput: call.rawInput || {} });
    askPermission(toolCallId, (answer) => {
      const outcome = answer?.outcome;
      const picked = outcome?.outcome === 'selected' ? String(outcome.optionId) : 'cancelled';
      answers.push(`${toolCallId}=${picked}`);
      const allowed = picked.startsWith('allow');
      update({ sessionUpdate: 'tool_call_update', toolCallId, status: allowed ? 'completed' : 'failed' });
      next(index + 1);
    }, { toolCallId, ...call }, options || PERMISSION_OPTIONS);
  };
  next(0);
}

const openPrompts = [];
let promptCount = 0;

function finishPrompt(entry, stopReason, n) {
  const index = openPrompts.indexOf(entry);
  if (index >= 0) openPrompts.splice(index, 1);
  result(entry.id, { stopReason, usage: usage(n) });
}

function onPrompt(msg) {
  promptCount += 1;
  const entry = { id: msg.id, n: promptCount };
  openPrompts.push(entry);
  const promptText = String(msg.params?.prompt?.[0]?.text || '');
  if (promptText === '/compact') {
    finishPrompt(entry, 'end_turn', 50);
    return;
  }
  switch (scenario) {
    case 'tool-calls':
      askToolCalls(entry);
      return;
    case 'steer':
      if (entry.n === 1) {
        update({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'run_command', kind: 'execute', status: 'pending', rawInput: { command: 'sleep 5' } });
        text('Working on it.');
        return;
      }
      // The steer: agy ends the earlier prompt at once with end_turn.
      for (const open of openPrompts.filter((other) => other !== entry)) finishPrompt(open, 'end_turn', 100);
      setTimeout(() => {
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed' });
        text(' Steered answer.');
        update({ sessionUpdate: 'usage_update', used: 3000, size: 1048576 });
        finishPrompt(entry, 'end_turn', 200);
      }, 30);
      return;
    case 'steer-exit':
    case 'steer-error-last':
      // The steer carries the rest of the turn, then fails as its last prompt.
      if (entry.n === 1) {
        text('Working on it.');
        return;
      }
      for (const open of openPrompts.filter((other) => other !== entry)) finishPrompt(open, 'end_turn', 100);
      setTimeout(() => {
        text(' Half an ans');
        if (scenario === 'steer-exit') {
          setTimeout(() => process.exit(3), 20);
          return;
        }
        openPrompts.splice(openPrompts.indexOf(entry), 1);
        error(msg.id, -32603, 'Internal error: quota hit, access_token=fake-secret-value, see https://quota.example.com/limits');
      }, 30);
      return;
    case 'steer-reject':
    case 'steer-reject-auth':
      // The steer's own prompt is refused while the first one runs on.
      if (entry.n === 1) {
        text('Working on it.');
        return;
      }
      openPrompts.splice(openPrompts.indexOf(entry), 1);
      if (scenario === 'steer-reject-auth') error(msg.id, -32000, 'Authentication required');
      else error(msg.id, -32603, 'Internal error: prompt refused, access_token=fake-secret-value');
      setTimeout(() => {
        text(' Done.');
        for (const open of [...openPrompts]) finishPrompt(open, 'end_turn', 100);
      }, 150);
      return;
    case 'exit-after-turn':
      setTimeout(() => process.exit(0), 30);
      break;
    case 'linger':
      // agy wakes itself after the turn (a background command ended).
      if (entry.n === 1) {
        const gap = Number(process.env.FAKE_AGY_LINGER_GAP_MS || 120);
        setTimeout(() => {
          text('Background job done.');
          setTimeout(() => text(' Tests pass.'), gap);
        }, 60);
      }
      break;
    case 'permission':
      update({ sessionUpdate: 'tool_call', toolCallId: 'tool-2', title: 'mcp_oar_relay_tool', kind: 'other', status: 'pending', rawInput: { action: 'list_relays' } });
      askPermission('tool-2', (answer) => {
        const allowed = answer?.outcome?.outcome === 'selected' && answer.outcome.optionId === 'allow_once';
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool-2', status: allowed ? 'completed' : 'failed' });
        text(allowed ? 'Tool ran.' : 'Tool was refused.');
        finishPrompt(entry, 'end_turn', 300);
      });
      return;
    case 'cancel-permission':
    case 'permission-after-cancel':
    case 'cancel-hang':
      update({ sessionUpdate: 'tool_call', toolCallId: 'tool-3', title: 'mcp_oar_relay_tool', kind: 'other', status: 'pending' });
      text('Asking first.');
      if (scenario === 'cancel-permission') askPermission('tool-3', () => {});
      return;
    case 'exit-mid-turn':
      text('Partial answer');
      setTimeout(() => process.exit(3), 20);
      return;
    case 'prompt-auth':
      openPrompts.splice(openPrompts.indexOf(entry), 1);
      error(msg.id, -32000, 'Authentication required');
      return;
    case 'prompt-quota':
      // The plan's limit as agy might say it: some text, then RESOURCE_EXHAUSTED.
      text('Half way.');
      openPrompts.splice(openPrompts.indexOf(entry), 1);
      setTimeout(() => error(msg.id, -32603, 'RESOURCE_EXHAUSTED: quota exceeded for this plan'), 20);
      return;
    case 'unknown-kind':
      update({ sessionUpdate: 'mystery_update', value: 1 });
      update({ sessionUpdate: 'mystery_update', value: 2 });
      break;
    default:
  }
  update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking about it.' } });
  text('Hello ');
  text('from the fake agent.');
  update({ sessionUpdate: 'usage_update', used: 1200, size: 1048576 });
  update({ sessionUpdate: 'session_info_update', title: 'Fake chat' });
  finishPrompt(entry, 'end_turn', 1000);
}

function onCancel() {
  if (scenario === 'cancel-hang') return;
  if (scenario === 'permission-after-cancel') {
    // A request that reaches the client after its session/cancel.
    askPermission('tool-late', () => {
      for (const open of [...openPrompts]) finishPrompt(open, 'cancelled', 10);
    });
    return;
  }
  for (const open of [...openPrompts]) {
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool-3', status: 'failed' });
    finishPrompt(open, 'cancelled', 10);
  }
}

function replayHistory() {
  update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'An earlier question' } });
  text('An earlier reply.');
  update({ sessionUpdate: 'tool_call', toolCallId: 'tool-old', title: 'read_file', kind: 'read', status: 'completed', rawInput: { path: '/home/dev/work/notes.md' } });
  update({ sessionUpdate: 'usage_update', used: 900, size: 1048576 });
  askPermission('tool-old', () => {});
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log(msg);
  if (msg.id != null && !msg.method) {
    const onAnswer = waitingAnswers.get(msg.id);
    waitingAnswers.delete(msg.id);
    onAnswer?.(msg.result);
    return;
  }
  switch (msg.method) {
    case 'initialize':
      if (scenario === 'stderr-token') {
        // A token split across two stderr writes.
        process.stderr.write('auth refreshed: ya29.fakeTOKEN');
        setTimeout(() => process.stderr.write('valueSPLIT123 ok\n'), 20);
      }
      if (scenario === 'stderr-long') {
        // Tokens right across the 16 KiB line cut, their tails in a later write.
        process.stderr.write(`${'x'.repeat(16375)} ya29.fakeLONGhead`);
        setTimeout(() => process.stderr.write('TAILsecret more\nbetween ok\n'), 20);
        setTimeout(() => process.stderr.write(`${'y'.repeat(16370)} access_token=fakeACCESShead`), 40);
        setTimeout(() => process.stderr.write('TAILaccess more\nafter ok\n'), 60);
      }
      result(msg.id, {
        protocolVersion: 1,
        agentInfo: { name: 'agy', version },
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
        authMethods: [{ id: 'google', name: 'Google' }],
      });
      return;
    case 'session/new':
      if (scenario === 'auth-required') { error(msg.id, -32000, 'Authentication required'); return; }
      result(msg.id, {
        sessionId: SESSION,
        models: scenario === 'fable-default'
          ? { availableModels: [...MODELS.availableModels, { modelId: 'claude-fable-5-1-high', name: 'Claude Fable 5.1 (High)' }], currentModelId: 'claude-fable-5-1-high' }
          : scenario.startsWith('fable-opaque')
            ? {
              availableModels: [...MODELS.availableModels, { modelId: 'MODEL_PLACEHOLDER_M26', name: 'Claude Fable 5' }],
              currentModelId: scenario === 'fable-opaque-default' ? 'MODEL_PLACEHOLDER_M26' : MODELS.currentModelId,
            }
            : MODELS,
        modes: scenario === 'tool-calls'
          ? { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' }] }
          : { currentModeId: 'default' },
      });
      if (scenario !== 'no-compact') {
        update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: 'Compact the context' }] });
      }
      return;
    case 'session/load':
      if (scenario === 'load-not-found') { error(msg.id, -32002, 'Session not found'); return; }
      if (scenario === 'slow-load') return;
      replayHistory();
      setTimeout(() => {
        result(msg.id, { models: MODELS });
        update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact' }] });
      }, 20);
      return;
    case 'session/set_model':
    case 'session/set_mode':
      result(msg.id, {});
      return;
    case 'session/prompt':
      onPrompt(msg);
      return;
    case 'session/cancel':
      onCancel();
      return;
    case 'session/close':
      result(msg.id, {});
      return;
    default:
      if (msg.id != null) error(msg.id, -32601, `Method not found: ${msg.method}`);
  }
});
rl.on('close', () => process.exit(0));
