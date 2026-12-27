// A stand-in for `agy acp --disable-telemetry` in tests, enough for the
// status probe and sign-out: initialize, session/new, session/close, logout.
// No network, no real binary; ids and paths are made up.
//
// FAKE_AGY_SIGNED: in (default) | out | error (stderr with links, then -32603)
// FAKE_AGY_SIGILL: 1 = print agy's missing-CPU-feature line and die of SIGILL
// FAKE_AGY_VERSION: the agentInfo.version it reports (default 9.9.9, a made-up build)
// FAKE_AGY_PROTOCOL: the protocolVersion it reports (default 1)
// FAKE_AGY_HANG: 1 = never answer initialize
// FAKE_AGY_LOG: a file each received method is appended to
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args[0] !== 'acp' || !args.includes('--disable-telemetry') || args.includes('--login')) {
  process.stderr.write(`fake agy: bad args ${JSON.stringify(args)}\n`);
  process.exit(3);
}
if (Object.keys(process.env).some((name) => /^(GEMINI_|GOOGLE_|CLOUDSDK_|OAR_)/i.test(name))
  || process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== 'true') {
  process.stderr.write('fake agy: environment breaks the limits\n');
  process.exit(4);
}

if (process.env.FAKE_AGY_SIGILL === '1') {
  process.stderr.write('FATAL ERROR: This binary was compiled with pclmul enabled, but this feature is not available on this processor (go/sigill-fail-fast).\n', () => {
    process.kill(process.pid, 'SIGILL');
  });
}

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const log = (method) => { if (process.env.FAKE_AGY_LOG) fs.appendFileSync(process.env.FAKE_AGY_LOG, `${method}\n`); };

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  log(msg.method);
  if (msg.method === 'initialize') {
    if (process.env.FAKE_AGY_HANG === '1') return;
    const caps = msg.params?.clientCapabilities;
    if (JSON.stringify(caps) !== JSON.stringify({ fs: { readTextFile: false, writeTextFile: false }, terminal: false })) {
      send({ id: msg.id, error: { code: -32602, message: 'unexpected client capabilities' } });
      return;
    }
    send({
      id: msg.id,
      result: {
        protocolVersion: Number(process.env.FAKE_AGY_PROTOCOL || 1),
        agentInfo: { name: 'antigravity', version: process.env.FAKE_AGY_VERSION || '9.9.9' },
        agentCapabilities: { loadSession: true, auth: { logout: true } },
        authMethods: [{ id: 'google', name: 'Google' }],
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    if (process.env.FAKE_AGY_SIGNED === 'error') {
      process.stderr.write('backend failed: see https://example.com/status?id=1 and http://localhost:8085/cb?code=4/0FakeAuthCode1234567 now\n', () => {
        setTimeout(() => send({ id: msg.id, error: { code: -32603, message: 'Internal error, see https://example.com/help' } }), 50);
      });
      return;
    }
    if ((process.env.FAKE_AGY_SIGNED || 'in') === 'out') {
      process.stderr.write('auth required, token 4/0FakeAuthCode1234567\n');
      send({ id: msg.id, error: { code: -32000, message: 'Authentication required' } });
      return;
    }
    send({
      id: msg.id,
      result: {
        sessionId: 'sess-fake-0001',
        models: {
          availableModels: [
            { modelId: 'gemini-helium-high', name: 'Gemini Helium (High)' },
            { modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' },
          ],
          currentModelId: 'gemini-helium-high',
        },
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'plan' }] },
      },
    });
    return;
  }
  if (msg.method === 'session/close' || msg.method === 'logout') {
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.id != null) send({ id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
});
rl.on('close', () => process.exit(0));
