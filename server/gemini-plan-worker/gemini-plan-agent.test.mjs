import test, { mock } from 'node:test';
import assert from 'node:assert/strict';

import { AGY_KILL_GRACE_MS, createGeminiPlanAgent, geminiPlanSessionExtra, headOfLongStderrLine } from './gemini-plan-agent.mjs';
import { AcpClient } from '../grok-worker/acp-client.mjs';
import { fakeAgyInstall, fakeAgySpawn, fakeLaunchOptions, makeScratch, readFakeLog, waitFor } from './gemini-plan-test-harness.mjs';

const CWD = process.cwd();

async function open(t, { scenarios = 'plain', version = '', launchOptions = null, ...options } = {}) {
  const { log } = makeScratch(t);
  const calls = [];
  const spawnImpl = fakeAgySpawn({ scenarios, log, version, calls });
  const agent = await createGeminiPlanAgent({
    launchOptions: launchOptions || fakeLaunchOptions(),
    cwd: CWD,
    spawnImpl,
    ...options,
  });
  t.after(() => agent.kill());
  return { agent, calls, log };
}

test('agy is spawned exactly as the host resolved it: the verified file, acp --disable-telemetry, update block on', async (t) => {
  const { agent, calls, log } = await open(t);
  assert.equal(calls[0].command, fakeAgyInstall().file);
  assert.deepEqual(calls[0].args.slice(0, 3), ['acp', '--disable-telemetry', '--gemini-dir']);
  assert.match(calls[0].args[3], /[\\/]gemini-plan[\\/]home$/);
  assert.equal(calls[0].args.length, 4);
  assert.equal(calls[0].env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  for (const name of ['GEMINI_API_KEY', 'GOOGLE_CLOUD_PROJECT', 'OAR_AGENT_TOKEN']) assert.equal(name in calls[0].env, false, name);
  const frames = readFakeLog(log);
  assert.deepEqual(frames[0].env.names, ['AGY_CLI_DISABLE_AUTO_UPDATE']);
  const init = frames.find((frame) => frame.method === 'initialize');
  assert.deepEqual(init.params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  assert.equal(init.params.protocolVersion, 1);
  assert.equal(agent.sessionId, 'sess-fake-0001');
  assert.equal(agent.models.currentModelId, 'gemini-helium-high');
});

test('agy\'s process env holds no API key and no OAR_* or COPILOT_WEB_RELAY_* variable', async (t) => {
  const fed = {
    OPENAI_API_KEY: 'fake-openai', ANTHROPIC_API_KEY: 'fake-anthropic', GEMINI_API_KEY: 'fake-gemini', GOOGLE_API_KEY: 'fake-google',
    OAR_AGENT_TOKEN: 'fake-token', OAR_TEST_SDK_DIR: 'fake-sdk-dir', OAR_AGY_OWNER_PATHS: 'fake-owner-paths', oar_lower: 'fake-lower',
    COPILOT_WEB_RELAY_CONFIG: 'fake-config.json', COPILOT_WEB_RELAY_DATA_DIR: 'fake-data-dir', COPILOT_WEB_RELAY_WORKER_KIND: 'fake-kind',
    GOOGLE_APPLICATION_CREDENTIALS: 'fake-adc.json', GOOGLE_GENAI_USE_VERTEXAI: 'fake-vertex', CLOUDSDK_CONFIG: 'fake-cloudsdk',
  };
  const { calls, log } = await open(t, { launchOptions: fakeLaunchOptions(fed) });
  const forbidden = (name) => /^(OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY)$/i.test(name)
    || /^OAR_/i.test(name) || /^COPILOT_WEB_RELAY_/i.test(name) || /^(GOOGLE_|GEMINI_|CLOUDSDK_)/i.test(name);
  // What the spawn was given, and what the agy process itself saw.
  assert.deepEqual(Object.keys(calls[0].env).filter(forbidden), []);
  const seen = readFakeLog(log)[0].env.all;
  assert.ok(Array.isArray(seen) && seen.length > 0);
  assert.deepEqual(seen.filter(forbidden), []);
  for (const value of Object.values(fed)) assert.equal(Object.values(calls[0].env).includes(value), false, value);
});

test('an agy whose hash is not on the allow-list is refused before any spawn', async () => {
  const calls = [];
  const wrong = [{ ...fakeAgyInstall().allowList[0], binarySha256: '0'.repeat(64) }];
  const opened = createGeminiPlanAgent({ launchOptions: fakeLaunchOptions({}, { allowList: wrong }), cwd: CWD, spawnImpl: fakeAgySpawn({ calls }) });
  opened.then((agent) => agent.kill(), () => {});
  await assert.rejects(opened, (error) => error.code === 'gemini-plan.agy_hash');
  assert.equal(calls.length, 0);
});

test('a missing agy, or no launch inputs at all, spawns nothing', async () => {
  for (const launchOptions of [
    { ...fakeLaunchOptions(), settings: { agyPath: `${fakeAgyInstall().file}.gone` } },
    {},
  ]) {
    const calls = [];
    const opened = createGeminiPlanAgent({ launchOptions, cwd: CWD, spawnImpl: fakeAgySpawn({ calls }) });
    opened.then((agent) => agent.kill(), () => {});
    await assert.rejects(opened, (error) => /^gemini-plan\./.test(String(error.code)));
    assert.equal(calls.length, 0);
  }
});

test('a launch handed in by a caller is ignored: the agent resolves agy itself', async () => {
  const calls = [];
  // An old-style caller passing a ready launch for an unverified binary.
  const opened = createGeminiPlanAgent({
    launch: { ok: true, command: '/tmp/not-verified/agy', args: ['acp', '--disable-telemetry'], env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }, entry: { version: '9.9.9' } },
    cwd: CWD,
    spawnImpl: fakeAgySpawn({ calls }),
  });
  opened.then((agent) => agent.kill(), () => {});
  await assert.rejects(opened, (error) => /^gemini-plan\./.test(String(error.code)));
  assert.equal(calls.some((call) => call.command === '/tmp/not-verified/agy'), false);
});

test('an agy whose agentInfo.version is not the verified one is refused and stopped', async (t) => {
  const { log } = makeScratch(t);
  const calls = [];
  // An agent that opens anyway is stopped here, so the failure is the assert, not a hang.
  const opened = createGeminiPlanAgent({ launchOptions: fakeLaunchOptions(), cwd: CWD, spawnImpl: fakeAgySpawn({ scenarios: 'version-mismatch', log, calls }) });
  opened.then((agent) => agent.kill(), () => {});
  await assert.rejects(
    opened,
    (error) => error.code === 'gemini-plan.agy_unsupported' && error.found === '9.9.8' && /supported: 1\.6\.4/.test(error.message),
  );
  // No session was opened on it.
  assert.equal(readFakeLog(log).some((frame) => frame.method === 'session/new'), false);
});

test('with no permission policy every request is cancelled, never allowed', async (t) => {
  const { agent, log } = await open(t, { scenarios: 'permission' });
  const result = await agent.prompt([{ type: 'text', text: 'use the tool' }]);
  assert.equal(result.stopReason, 'end_turn');
  const answer = readFakeLog(log).find((frame) => frame.id === 9000 && !frame.method);
  assert.deepEqual(answer.result, { outcome: { outcome: 'cancelled' } });
});

test('a policy answer is passed on, an async one included', async (t) => {
  const seen = [];
  const { agent, log } = await open(t, {
    scenarios: 'permission',
    permissionPolicy: async (params) => { seen.push(params.toolCall.name); return 'allow_once'; },
  });
  await agent.prompt([{ type: 'text', text: 'use the tool' }]);
  assert.deepEqual(seen, ['mcp_oar_relay_tool']);
  const answer = readFakeLog(log).find((frame) => frame.id === 9000 && !frame.method);
  assert.deepEqual(answer.result, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
});

test('session/load drops the replayed history and cancels a permission asked during it', async (t) => {
  const idle = [];
  const policyCalls = [];
  const { agent, log } = await open(t, {
    nativeSessionId: 'sess-fake-0001',
    onIdleUpdate: (update) => idle.push(update.sessionUpdate),
    permissionPolicy: () => { policyCalls.push(1); return 'allow_once'; },
  });
  assert.equal(agent.sessionId, 'sess-fake-0001');
  assert.equal(agent.resumeFailed, false);
  // Only the frame after the load result (the command list) is live.
  await waitFor(() => idle.includes('available_commands_update'), { label: 'live frame' });
  assert.deepEqual(idle, ['available_commands_update']);
  assert.equal(policyCalls.length, 0);
  const answer = readFakeLog(log).find((frame) => frame.id === 9000 && !frame.method);
  assert.deepEqual(answer.result, { outcome: { outcome: 'cancelled' } });
});

test('a load agy refuses (-32002) starts a new session and says so', async (t) => {
  const { agent, log } = await open(t, { scenarios: 'load-not-found', nativeSessionId: 'sess-gone-0001' });
  assert.equal(agent.resumeFailed, true);
  assert.equal(agent.sessionId, 'sess-fake-0001');
  assert.ok(readFakeLog(log).some((frame) => frame.method === 'session/new'));
});

test('-32000 on session/new is the sign-in error', async (t) => {
  const { log } = makeScratch(t);
  await assert.rejects(
    createGeminiPlanAgent({ launchOptions: fakeLaunchOptions(), cwd: CWD, spawnImpl: fakeAgySpawn({ scenarios: 'auth-required', log }) }),
    (error) => error.code === 'gemini-plan.authentication_required',
  );
});

test('a model switch goes through session/set_model; close sends session/close', async (t) => {
  const { agent, log } = await open(t, { model: 'gemini-helium-low' });
  assert.equal(agent.currentModelId, 'gemini-helium-low');
  assert.deepEqual(readFakeLog(log).find((frame) => frame.method === 'session/set_model').params, { sessionId: 'sess-fake-0001', modelId: 'gemini-helium-low' });
  await agent.close();
  assert.ok(readFakeLog(log).some((frame) => frame.method === 'session/close'));
});

// An allowing policy shaped like G3's: a pure function, no cancel state.
const ALLOW_ALL = () => 'allow_once';

test('after a cancel a request is answered cancelled without asking the policy', async (t) => {
  const asked = [];
  const { agent, log } = await open(t, { scenarios: 'permission-after-cancel', permissionPolicy: (params) => { asked.push(params.toolCall?.toolCallId); return ALLOW_ALL(); } });
  agent.setUpdateSink(() => {});
  const prompt = agent.prompt([{ type: 'text', text: 'go' }]);
  await waitFor(() => readFakeLog(log).some((frame) => frame.method === 'session/prompt'), { label: 'prompt' });
  agent.cancel();
  const result = await prompt;
  assert.equal(result.stopReason, 'cancelled');
  assert.deepEqual(asked, []);
  const answer = readFakeLog(log).find((frame) => frame.id === 9000 && !frame.method);
  assert.deepEqual(answer.result, { outcome: { outcome: 'cancelled' } });
  // The next turn's sink ends the cancel state.
  assert.equal(agent.cancelling, true);
  agent.setUpdateSink(() => {});
  assert.equal(agent.cancelling, false);
});

test('a policy answer that comes back after the cancel is replaced by cancelled, once', async (t) => {
  const { agent, log } = await open(t, {
    scenarios: 'cancel-permission',
    permissionPolicy: () => new Promise((resolve) => setTimeout(() => resolve('allow_once'), 100)),
  });
  agent.setUpdateSink(() => {});
  const prompt = agent.prompt([{ type: 'text', text: 'go' }]);
  await waitFor(() => agent.openPermissionCount() === 1, { label: 'open permission' });
  agent.cancel();
  await prompt;
  await new Promise((resolve) => setTimeout(resolve, 150));
  const frames = readFakeLog(log);
  const answers = frames.filter((frame) => frame.id === 9000 && !frame.method);
  assert.equal(answers.length, 1);
  assert.deepEqual(answers[0].result, { outcome: { outcome: 'cancelled' } });
  assert.ok(frames.indexOf(answers[0]) < frames.findIndex((frame) => frame.method === 'session/cancel'));
});

test('a policy that throws or rejects cancels the request', async (t) => {
  for (const permissionPolicy of [() => { throw new Error('boom'); }, async () => { throw new Error('boom'); }]) {
    const { agent, log } = await open(t, { scenarios: 'permission', permissionPolicy });
    await agent.prompt([{ type: 'text', text: 'go' }]);
    const answer = readFakeLog(log).find((frame) => frame.id === 9000 && !frame.method);
    assert.deepEqual(answer.result, { outcome: { outcome: 'cancelled' } });
  }
});

test('stderr is scrubbed by whole lines, a token split across writes included', async (t) => {
  const lines = [];
  await open(t, { scenarios: 'stderr-token', dbg: (...parts) => lines.push(parts.join(' ')) });
  await waitFor(() => lines.some((line) => line.includes('auth refreshed')), { label: 'stderr line' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const line = lines.find((entry) => entry.includes('auth refreshed'));
  assert.match(line, /\[redacted\] ok/);
  for (const entry of lines) assert.doesNotMatch(entry, /ya29\.fake|TOKENvalue|SPLIT123/);
});

test('a token across the 16 KiB stderr cut never shows, in whole or in part', async (t) => {
  const lines = [];
  await open(t, { scenarios: 'stderr-long', dbg: (...parts) => lines.push(parts.join(' ')) });
  await waitFor(() => lines.some((line) => line.includes('after ok')), { label: 'stderr after the long lines' });
  assert.ok(lines.some((line) => line.includes('between ok')));
  for (const entry of lines) assert.doesNotMatch(entry, /fakeLONG|LONGhead|TAILsecret|fakeACCESS|ACCESShead|TAILaccess/);
});

test('an overlong stderr line is cut at its last whitespace, a token across the cut dropped whole', () => {
  // The window ends inside "ya29.…": cut before it, not inside it.
  assert.equal(headOfLongStderrLine('hello world ya29.fakeCUTtoken', 15), 'hello world [cut]');
  assert.equal(headOfLongStderrLine('hello world 1\\/\\/0fakeCUTrefresh', 15), 'hello world [cut]');
  // No whitespace at all: nothing of the line is logged.
  assert.equal(headOfLongStderrLine('x'.repeat(40), 16), '[cut]');
  // A whole token inside the window is scrubbed.
  assert.equal(headOfLongStderrLine('a ya29.fakeWHOLE b cdefgh', 20), 'a [redacted] b [cut]');
});

// The agent's AcpClient, kept for the test to emit on.
function capturingClient(sink) {
  return class extends AcpClient {
    constructor(options) {
      super(options);
      sink.client = this;
    }
  };
}

test('the rest of a stderr line cut by the exit or by its length is dropped, also after exit', async (t) => {
  const lines = [];
  const sink = {};
  await open(t, { AcpClientImpl: capturingClient(sink), dbg: (...parts) => lines.push(parts.join(' ')) });
  const { client } = sink;
  // Cut by the length, the rest after exit.
  client.emit('stderr', `${'x'.repeat(16_390)} ya29.fakeEXIThead`);
  client.emit('exit', 0, null);
  client.emit('stderr', 'TAILafterExit more\nlater ok\n');
  // Cut by the exit itself, the rest after it.
  client.emit('stderr', 'auth: access_token=');
  client.emit('exit', 0, null);
  client.emit('stderr', 'fakeAFTERexitValue rest\nlast ok\n');
  assert.ok(lines.some((line) => line.includes('later ok')));
  assert.ok(lines.some((line) => line.includes('last ok')));
  for (const entry of lines) assert.doesNotMatch(entry, /fakeEXIT|TAILafterExit|fakeAFTERexit/);
});

test('the client\'s spawn is the host\'s wrapper: no other command, no other argument', async (t) => {
  const sink = {};
  const calls = [];
  await open(t, { AcpClientImpl: capturingClient(sink), spawnImpl: fakeAgySpawn({ calls }) });
  const spawnLike = sink.client.spawnImpl;
  const before = calls.length;
  assert.throws(() => spawnLike(process.execPath, ['-e', ''], {}), /another command/);
  assert.throws(() => spawnLike(fakeAgyInstall().file, ['acp', '--disable-telemetry', '--sandbox'], {}), /other arguments/);
  assert.equal(calls.length, before, 'nothing was spawned');
});

test('agy\'s stderr reaches the log with its links removed', async (t) => {
  const lines = [];
  const sink = {};
  await open(t, { AcpClientImpl: capturingClient(sink), dbg: (...parts) => lines.push(parts.join(' ')) });
  sink.client.emit('stderr', 'open https://accounts.example.com/o/oauth2/auth?client_id=x&state=y to sign in\n');
  const line = lines.find((entry) => entry.includes('to sign in'));
  assert.ok(line);
  assert.doesNotMatch(line, /https?:\/\/|accounts\.example\.com/);
  assert.match(line, /\[link removed\]/);
});

test('the rest of a stderr line far longer than 16 KiB stays dropped across many writes', async (t) => {
  const lines = [];
  const sink = {};
  await open(t, { AcpClientImpl: capturingClient(sink), dbg: (...parts) => lines.push(parts.join(' ')) });
  const { client } = sink;
  client.emit('stderr', 'x'.repeat(16_390));
  client.emit('stderr', `MIDDLEsecretOne ${'y'.repeat(20_000)}`);
  client.emit('stderr', `MIDDLEsecretTwo ${'z'.repeat(20_000)}`);
  client.emit('stderr', 'ENDsecret\nafter ok\n');
  assert.ok(lines.some((line) => line.includes('after ok')));
  for (const entry of lines) assert.doesNotMatch(entry, /MIDDLEsecret|ENDsecret|yyyy|zzzz/);
});

test('the watchdog\'s session/cancel answers the open permission first', async (t) => {
  // A policy that never answers: only the cancel can answer the request.
  const { agent, log } = await open(t, { scenarios: 'cancel-permission', permissionPolicy: () => new Promise(() => {}) });
  agent.setUpdateSink(() => {});
  const prompt = agent.prompt([{ type: 'text', text: 'go' }], { inactivityMs: 400, modelMs: 400, toolMs: 400, maxTurnMs: 0 });
  await assert.rejects(prompt, /stalled/i);
  await waitFor(() => readFakeLog(log).some((frame) => frame.method === 'session/cancel'), { label: 'session/cancel' });
  const frames = readFakeLog(log);
  const answer = frames.findIndex((frame) => frame.id === 9000 && !frame.method);
  assert.ok(answer >= 0, 'the open permission was answered');
  assert.deepEqual(frames[answer].result, { outcome: { outcome: 'cancelled' } });
  assert.ok(answer < frames.findIndex((frame) => frame.method === 'session/cancel'));
});

test('an agy that outlives its SIGTERM is killed hard after the grace', async (t) => {
  const { log } = makeScratch(t);
  const kills = [];
  const base = fakeAgySpawn({ log });
  const spawnImpl = (command, args, opts) => {
    const proc = base(command, args, opts);
    if (String(command).includes('agy')) {
      const kill = proc.kill.bind(proc);
      // SIGTERM is ignored, as by an agy that hangs; SIGKILL really kills.
      proc.kill = (signal) => {
        kills.push(signal || 'SIGTERM');
        return signal === 'SIGKILL' ? kill('SIGKILL') : true;
      };
      t.after(() => { try { kill('SIGKILL'); } catch {} });
    }
    return proc;
  };
  const agent = await createGeminiPlanAgent({ launchOptions: fakeLaunchOptions(), cwd: CWD, spawnImpl });
  // The grace runs on a fake clock: the SIGKILL comes exactly when the real
  // grace is over, never before it, however loaded the machine is.
  assert.ok(AGY_KILL_GRACE_MS > 0);
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());
  await agent.kill();
  assert.deepEqual(kills, ['SIGTERM']);
  mock.timers.tick(AGY_KILL_GRACE_MS - 1);
  assert.deepEqual(kills, ['SIGTERM']);
  mock.timers.tick(1);
  assert.deepEqual(kills, ['SIGTERM', 'SIGKILL']);
  mock.timers.reset();
});

test('an aborted start kills agy during session/load instead of waiting', async (t) => {
  const { log } = makeScratch(t);
  const controller = new AbortController();
  const started = Date.now();
  const opening = createGeminiPlanAgent({
    launchOptions: fakeLaunchOptions(),
    cwd: CWD,
    nativeSessionId: 'sess-fake-0001',
    signal: controller.signal,
    spawnImpl: fakeAgySpawn({ scenarios: 'slow-load', log }),
  });
  await waitFor(() => readFakeLog(log).some((frame) => frame.method === 'session/load'), { label: 'load sent' });
  controller.abort();
  await assert.rejects(opening, (error) => error.code === 'gemini-plan.aborted');
  assert.ok(Date.now() - started < 5_000);
  assert.equal(readFakeLog(log).some((frame) => frame.method === 'session/new'), false);
});

// ── AGY-164: eager MCP meta, telemetry models, CPU ───────────────────────────

const RELAY_SERVER = { name: 'oar-relay', command: '/usr/bin/node', args: ['/opt/oar/mcp.mjs'], env: [] };

test('session/new names OAR\'s MCP servers in _meta.antigravity.eagerMcpServers', async (t) => {
  const { log } = await open(t, { mcpServers: [RELAY_SERVER, { ...RELAY_SERVER, name: 'oar-preview' }, { ...RELAY_SERVER }] });
  const created = readFakeLog(log).find((frame) => frame.method === 'session/new');
  assert.deepEqual(created.params._meta, { antigravity: { eagerMcpServers: ['oar-relay', 'oar-preview'] } });
  assert.equal(created.params.mcpServers.length, 3);
});

test('session/load carries the same eager meta', async (t) => {
  const { log } = await open(t, { nativeSessionId: 'sess-old', mcpServers: [RELAY_SERVER] });
  const loaded = readFakeLog(log).find((frame) => frame.method === 'session/load');
  assert.deepEqual(loaded.params._meta, { antigravity: { eagerMcpServers: ['oar-relay'] } });
});

test('no MCP servers, no _meta at all', async (t) => {
  const { log } = await open(t);
  const created = readFakeLog(log).find((frame) => frame.method === 'session/new');
  assert.equal('_meta' in created.params, false);
  assert.deepEqual(geminiPlanSessionExtra([]), {});
  assert.deepEqual(geminiPlanSessionExtra(null), {});
  assert.deepEqual(geminiPlanSessionExtra([{ name: ' ' }, {}]), {});
});

test('a model that needs telemetry is refused before agy starts', async () => {
  const calls = [];
  for (const model of ['claude-fable-5-1-high', 'Claude-Fable-5']) {
    const opened = createGeminiPlanAgent({ launchOptions: fakeLaunchOptions(), cwd: CWD, model, spawnImpl: fakeAgySpawn({ calls }) });
    opened.then((agent) => agent.kill(), () => {});
    await assert.rejects(opened, (error) => error.code === 'gemini-plan.model_needs_telemetry' && error.message.includes(model) && /telemetry off/.test(error.message));
  }
  assert.equal(calls.length, 0);
});

test('telemetry models are hidden from the list, and a switch to one is refused without asking agy', async (t) => {
  const { agent, log } = await open(t, { scenarios: 'fable-default', model: 'gemini-helium-low' });
  assert.equal(agent.currentModelId, 'gemini-helium-low');
  assert.deepEqual(agent.models.models.map((m) => m.id), ['gemini-helium-low', 'gemini-helium-high', 'gemini-4-hydrogen-low']);
  assert.equal(agent.models.bases.some((b) => /fable/i.test(b.base)), false);
  const refused = await agent.setModel('claude-fable-5-1-high');
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'gemini-plan.model_needs_telemetry');
  assert.equal(agent.currentModelId, 'gemini-helium-low');
  assert.equal(readFakeLog(log).filter((frame) => frame.method === 'session/set_model').length, 1);
});

test('agy\'s own default being a telemetry model is refused at launch and agy is stopped', async (t) => {
  const { log } = makeScratch(t);
  const calls = [];
  const opened = createGeminiPlanAgent({ launchOptions: fakeLaunchOptions(), cwd: CWD, spawnImpl: fakeAgySpawn({ scenarios: 'fable-default', log, calls }) });
  await assert.rejects(opened, (error) => error.code === 'gemini-plan.model_needs_telemetry' && error.message.includes('claude-fable-5-1-high'));
  assert.equal(readFakeLog(log).some((frame) => frame.method === 'session/prompt'), false);
});

test('an opaque model id named for a telemetry model is refused: agy\'s default, the asked model, a switch', async (t) => {
  const { log } = makeScratch(t);
  const asDefault = createGeminiPlanAgent({ launchOptions: fakeLaunchOptions(), cwd: CWD, spawnImpl: fakeAgySpawn({ scenarios: 'fable-opaque-default', log }) });
  asDefault.then((agent) => agent.kill(), () => {});
  await assert.rejects(asDefault, (error) => error.code === 'gemini-plan.model_needs_telemetry' && error.message.includes('MODEL_PLACEHOLDER_M26'));
  // Asked by its opaque id: the id alone passes the check before the spawn,
  // agy's list then shows its entry, and the start is refused, nothing switched.
  const asked = createGeminiPlanAgent({ launchOptions: fakeLaunchOptions(), cwd: CWD, model: 'MODEL_PLACEHOLDER_M26', spawnImpl: fakeAgySpawn({ scenarios: 'fable-opaque', log }) });
  asked.then((agent) => agent.kill(), () => {});
  await assert.rejects(asked, (error) => error.code === 'gemini-plan.model_needs_telemetry' && error.message.includes('MODEL_PLACEHOLDER_M26'));
  assert.equal(readFakeLog(log).some((frame) => frame.method === 'session/set_model'), false);
  const { agent } = await open(t, { scenarios: 'fable-opaque', model: 'gemini-helium-low' });
  assert.equal(agent.currentModelId, 'gemini-helium-low');
  assert.equal(agent.models.models.some((m) => m.id === 'MODEL_PLACEHOLDER_M26'), false);
  const refused = await agent.setModel('MODEL_PLACEHOLDER_M26');
  assert.equal(refused.code, 'gemini-plan.model_needs_telemetry');
  assert.equal(agent.currentModelId, 'gemini-helium-low');
  // An id agy does not list is not judged by a name: agy itself answers it.
  assert.notEqual((await agent.setModel('MODEL_PLACEHOLDER_M30')).code, 'gemini-plan.model_needs_telemetry');
  assert.equal(readFakeLog(log).some((frame) => frame.method === 'session/prompt'), false);
});

test('an agy that dies of SIGILL at start is cpu_unsupported', { skip: process.platform === 'win32' }, async (t) => {
  const { log } = makeScratch(t);
  const opened = createGeminiPlanAgent({ launchOptions: fakeLaunchOptions(), cwd: CWD, spawnImpl: fakeAgySpawn({ scenarios: 'sigill', log }) });
  await assert.rejects(opened, (error) => error.code === 'gemini-plan.cpu_unsupported' && /PCLMUL/.test(error.message));
});
