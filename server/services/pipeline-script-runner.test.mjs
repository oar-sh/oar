import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createHash } from 'node:crypto';

import {
  ENV_ALLOWED,
  SCRIPT_ERROR_MESSAGE_MAX,
  SCRIPT_RESULT_MAX_BYTES,
  STDERR_TAIL_LABEL,
  STDERR_TAIL_MAX_CHARS,
  STDERR_TAIL_MAX_LINES,
  checkCommand,
  confineCwd,
  createProcessProbe,
  isInside,
  placeResultFiles,
  scriptEnv,
  scriptPaths,
  startScript,
  statStartTicks,
  stderrTail,
  validScriptId,
} from './pipeline-script-runner.mjs';
import { checkPortValue } from '../../shared/pipeline-ports.mjs';
import { pointSqliteTempDir } from './database-file.mjs';

const NODE = process.execPath;

// The first bytes of a PNG of that size: enough for its header to be read.
function pngBytes(width, height) {
  const head = Buffer.alloc(64);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'latin1');
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return head;
}

// A workspace root with a work folder and a script file, a data folder and a
// folder outside the root; removed after the test.
function place(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-script-runner-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'root');
  const work = path.join(root, 'work');
  const outside = path.join(base, 'outside');
  const data = path.join(base, 'data');
  for (const dir of [work, outside, data]) fs.mkdirSync(dir, { recursive: true });
  const script = (name, body) => {
    const file = path.join(work, name);
    fs.writeFileSync(file, body);
    return file;
  };
  return { base, root, work, outside, data, script };
}

// The script writes `value` (JSON) as its result.
const WRITE_RESULT = (value) => `require('node:fs').writeFileSync(process.env.OAR_STEP_OUTPUTS, ${JSON.stringify(JSON.stringify(value))});`;

async function run(p, options) {
  const started = await startScript({ dataDir: p.data, workspaceRoot: p.root, runId: 'run_1', stepId: 'stp_1', cwd: 'work', ...options });
  if (!started.ok) return { started };
  return { started, result: await started.done };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

async function gone(pid, ms = 10_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!alive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !alive(pid);
}

test('ids and commands: plain ids only, a command is a list of texts with the program first', () => {
  for (const id of ['run_1', 'stp-ABC_09', 'a'.repeat(80)]) assert.equal(validScriptId(id), true, id);
  for (const id of ['', '../x', 'a/b', 'a\\b', 'a.b', 'a b', 'a'.repeat(81), 5, null]) assert.equal(validScriptId(id), false, String(id));
  assert.deepEqual(checkCommand(['node', 'x.js']), { ok: true });
  assert.equal(checkCommand('node x.js').code, 'script_command');
  assert.equal(checkCommand([]).code, 'script_command');
  assert.equal(checkCommand(['node', 5]).code, 'script_command');
  assert.equal(checkCommand(['node', 'a\0b']).code, 'script_command');
  assert.equal(checkCommand(['  ', 'x']).code, 'script_command');
  assert.equal(checkCommand(new Array(201).fill('x')).code, 'script_command');
});

test('paths: the log, inputs and result of a step sit in <data>/pipelines/runs/<run>/', () => {
  const paths = scriptPaths(path.join('/', 'data'), 'run_1', 'stp_1');
  assert.equal(paths.runDir, path.join('/', 'data', 'pipelines', 'runs', 'run_1'));
  assert.equal(paths.log, path.join(paths.runDir, 'stp_1.log'));
  assert.equal(paths.inputs, path.join(paths.runDir, 'stp_1.inputs.json'));
  assert.equal(paths.outputs, path.join(paths.runDir, 'stp_1.outputs.json'));
  assert.equal(paths.scripts, path.join(paths.runDir, 'stp_1.scripts'));
  assert.equal(scriptPaths('/data', 'run_1', 'stp_1', path.join('/', 'peer')).runDir, path.join('/', 'peer', 'run_1'));
  assert.equal(isInside(path.join('/', 'a'), path.join('/', 'a', 'b')), true);
  assert.equal(isInside(path.join('/', 'a'), path.join('/', 'a')), true);
  assert.equal(isInside(path.join('/', 'a'), path.join('/', 'ab')), false);
  assert.equal(isInside(path.join('/', 'a'), path.join('/', 'b')), false);
});

test('env: only the allowed names pass; tokens, peer and provider keys never reach a script', () => {
  const source = {
    PATH: '/bin',
    Path: '/win',
    SystemRoot: 'C:\\Windows', // platform-agnostic: an opaque env value, never read as a path
    CUDA_VISIBLE_DEVICES: '0',
    NVIDIA_VISIBLE_DEVICES: 'all',
    OAR_AGENT_TOKEN: 'fake-agent-token',
    OAR_CLI_TOKEN: 'fake-cli-token',
    COPILOT_WEB_RELAY_CONFIG: '/x/config.json',
    ANTHROPIC_API_KEY: 'fake-key',
    OPENAI_API_KEY: 'fake-key',
    GITHUB_TOKEN: 'fake-token',
    AWS_SECRET_ACCESS_KEY: 'fake-secret',
    NODE_OPTIONS: '--require x',
    NUMBER: 5,
  };
  const env = scriptEnv(source, { OAR_RUN_ID: 'run_1' });
  assert.deepEqual(Object.keys(env).sort(), ['CUDA_VISIBLE_DEVICES', 'NVIDIA_VISIBLE_DEVICES', 'OAR_RUN_ID', 'PATH', 'Path', 'SystemRoot']);
  assert.ok(!ENV_ALLOWED.some((name) => /TOKEN|KEY|SECRET|PASSWORD|OAR_|COPILOT|NODE_OPTIONS/.test(name)));
});

test('env: a script gets the temp folder from before the relay pointed SQLite\'s into its data folder', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-script-env-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const source = { PATH: '/usr/bin', TEMP: '/home/dev/temp', TMP: '/home/dev/tmp' };
  const pointed = pointSqliteTempDir(dataDir, { platform: 'win32', env: source, logger: null });
  assert.equal(source.TMP, pointed, 'the relay itself runs on the data folder\'s tmp/');
  const env = scriptEnv(source, { OAR_RUN_ID: 'run_1' });
  assert.equal(env.TEMP, '/home/dev/temp');
  assert.equal(env.TMP, '/home/dev/tmp');
  assert.ok(!Object.values(env).includes(pointed), 'no name of the script\'s points at the data folder');
  assert.equal(source.TMP, pointed, 'the relay\'s own environment stays as it is');
});

test('cwd: inside the workspace root only; .., absolute paths and links out are refused', async (t) => {
  const p = place(t);
  assert.deepEqual(await confineCwd(p.root, 'work'), { ok: true, dir: p.work, root: p.root });
  assert.equal((await confineCwd(p.root, '')).dir, p.root);
  assert.equal((await confineCwd(p.root, p.work)).dir, p.work);
  assert.equal((await confineCwd(p.root, 'work/../work')).dir, p.work);
  const refused = async (root, cwd, pattern) => {
    const answer = await confineCwd(root, cwd);
    assert.equal(answer.ok, false, `${cwd} should be refused`);
    assert.equal(answer.code, 'cwd_refused');
    assert.match(answer.message, pattern);
  };
  await refused(p.root, '..', /outside this relay's workspace root/);
  await refused(p.root, '../outside', /outside/);
  await refused(p.root, 'work/../../outside', /outside/);
  await refused(p.root, p.outside, /outside/);
  await refused(p.root, 'missing', /does not exist/);
  fs.writeFileSync(path.join(p.root, 'file.txt'), 'x');
  await refused(p.root, 'file.txt', /not a folder/);
  await refused('', 'work', /no workspace root/);
  await refused(path.join(p.base, 'no-root'), 'work', /cannot be read/);
  // A junction (Windows) or a folder link (elsewhere) inside the root that points out of it.
  fs.symlinkSync(p.outside, path.join(p.root, 'escape'), 'junction');
  await refused(p.root, 'escape', /outside/);
  // A link that stays inside is fine; its real path is used.
  fs.symlinkSync(p.work, path.join(p.root, 'alias'), 'junction');
  assert.equal((await confineCwd(p.root, 'alias')).dir, p.work);
});

test('a script runs as an argv list without a shell, in its cwd, with the OAR_ variables and no secrets', async (t) => {
  const p = place(t);
  const file = p.script('echo.js', `
    const fs = require('node:fs');
    const env = Object.keys(process.env);
    fs.writeFileSync(process.env.OAR_STEP_OUTPUTS, JSON.stringify({
      args: process.argv.slice(2),
      cwd: process.cwd(),
      inputs: JSON.parse(fs.readFileSync(process.env.OAR_STEP_INPUTS, 'utf8')),
      oar: env.filter((name) => name.startsWith('OAR_')).sort(),
      leaked: env.filter((name) => /TOKEN|API_KEY|COPILOT/i.test(name)),
      runDir: process.env.OAR_RUN_DIR,
      relay: process.env.OAR_RELAY,
    }));
    console.log('hello from the script');
  `);
  const args = ['a b', '$(echo pwned)', '`id`', '&&', 'echo', 'x', '|', '>', 'out.txt', '%PATH%', '$HOME', '"quoted"', "it's", ''];
  const envSource = { ...process.env, OAR_AGENT_TOKEN: 'fake-agent-token', ANTHROPIC_API_KEY: 'fake-key', COPILOT_WEB_RELAY_CONFIG: 'x' };
  const outputs = [];
  const { started, result } = await run(p, { command: [NODE, file, ...args], inputs: { id: 'one' }, runRelay: 'relay Ä 2', envSource, onOutput: (n) => outputs.push(n) });
  assert.equal(started.ok, true);
  assert.equal(started.cwd, p.work);
  assert.equal(typeof started.pid, 'number');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.outputs.args, args, 'every entry arrives as written: no shell split, expanded or redirected');
  assert.equal(fs.realpathSync(result.outputs.cwd), p.work);
  assert.deepEqual(result.outputs.inputs, { id: 'one' });
  assert.deepEqual(result.outputs.oar, ['OAR_RELAY', 'OAR_RUN_DIR', 'OAR_RUN_ID', 'OAR_STEP_ID', 'OAR_STEP_INPUTS', 'OAR_STEP_OUTPUTS']);
  assert.equal(result.outputs.relay, 'relay Ä 2', 'the run\'s relay name, as it is');
  assert.deepEqual(result.outputs.leaked, []);
  assert.equal(result.outputs.runDir, path.join(p.data, 'pipelines', 'runs', 'run_1'));
  assert.equal(fs.existsSync(path.join(p.work, 'out.txt')), false, 'no redirection happened');
  assert.ok(outputs.length >= 1);
  // The log: a header with the command and cwd, the output, the exit.
  const log = fs.readFileSync(path.join(p.data, 'pipelines', 'runs', 'run_1', 'stp_1.log'), 'utf8');
  assert.equal(started.paths.log, path.join(p.data, 'pipelines', 'runs', 'run_1', 'stp_1.log'));
  assert.ok(log.startsWith(`# ${JSON.stringify([NODE, file, ...args])} in ${p.work}\n`), log);
  assert.match(log, /hello from the script/);
  assert.ok(log.endsWith('# exit 0\n'), log);
});

test('onSpawn hears the pid right after the spawn, before the job assign has answered', async (t) => {
  const p = place(t);
  const { EventEmitter } = await import('node:events');
  const child = Object.assign(new EventEmitter(), { pid: 4242, stdout: new EventEmitter(), stderr: new EventEmitter() });
  let answer;
  const assigned = [];
  const job = {
    // Never answers until the test lets it (a hung PowerShell round trip).
    assign: (pid) => { assigned.push(pid); return new Promise((resolve) => { answer = resolve; }); },
    end() {},
    kill() {},
  };
  const spawned = [];
  const starting = startScript({
    dataDir: p.data, workspaceRoot: p.root, runId: 'run_1', stepId: 'stp_s', cwd: 'work', command: [NODE, '-e', ''],
    platform: 'win32', scriptJob: async () => job, spawnImpl: () => child, onSpawn: (pid) => spawned.push(pid),
  });
  const until = Date.now() + 10_000;
  while (!assigned.length && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(assigned, [4242], 'the assign is pending');
  assert.deepEqual(spawned, [4242], 'onSpawn was called before it answered');
  answer(true);
  const started = await starting;
  assert.deepEqual([started.ok, started.pid], [true, 4242]);
  assert.deepEqual(spawned, [4242], 'once');
  child.emit('close', 1, null);
  assert.equal((await started.done).code, 'script_exit');
});

test('bad ids are refused before any path is made', async (t) => {
  const p = place(t);
  for (const [runId, stepId] of [['../escape', 'stp_1'], ['run_1', '..\\x'], ['run_1', 'a/b']]) {
    const answer = await startScript({ dataDir: p.data, workspaceRoot: p.root, runId, stepId, command: [NODE, '-e', ''] });
    assert.equal(answer.code, 'script_ids');
  }
  assert.equal(fs.existsSync(path.join(p.data, 'pipelines')), false);
  assert.equal((await startScript({ dataDir: p.data, workspaceRoot: p.root, runId: 'run_1', stepId: 'stp_1', command: [NODE, '-e', ''], cwd: '..' })).code, 'cwd_refused');
  assert.equal((await startScript({ dataDir: p.data, workspaceRoot: p.root, runId: 'run_1', stepId: 'stp_1', command: 'node -e 1' })).code, 'script_command');
  assert.equal((await startScript({ dataDir: '', workspaceRoot: p.root, runId: 'run_1', stepId: 'stp_1', command: [NODE] })).code, 'script_start');
});

test('exit codes and results: non-zero, no result, bad JSON, not an object, too big and a missing program fail', async (t) => {
  const p = place(t);
  const failed = async (body, code, pattern) => {
    const { result } = await run(p, { command: [NODE, '-e', body] });
    assert.equal(result.ok, false, body);
    assert.equal(result.code, code, `${body}: ${result.message}`);
    assert.match(result.message, pattern);
  };
  await failed(`${WRITE_RESULT({ x: 1 })} process.exit(3)`, 'script_exit', /code 3/);
  await failed('', 'script_result', /wrote no result/);
  await failed("require('node:fs').writeFileSync(process.env.OAR_STEP_OUTPUTS, '{nope')", 'script_result', /not valid JSON/);
  await failed(WRITE_RESULT([1, 2]), 'script_result', /JSON object/);
  await failed(`require('node:fs').writeFileSync(process.env.OAR_STEP_OUTPUTS, JSON.stringify({ x: 'y'.repeat(${SCRIPT_RESULT_MAX_BYTES}) }))`, 'script_result', /above 64 KB/);
  // An old result of an earlier attempt is removed before the start.
  await run(p, { command: [NODE, '-e', WRITE_RESULT({ x: 1 })] });
  await failed('', 'script_result', /wrote no result/);
  const missing = await run(p, { command: [path.join(p.work, 'no-such-program.exe')] });
  const answer = missing.result || missing.started;
  assert.equal(answer.ok, false);
  assert.equal(answer.code, 'script_start');
  // A BOM before the JSON is fine.
  const bom = await run(p, { command: [NODE, '-e', "require('node:fs').writeFileSync(process.env.OAR_STEP_OUTPUTS, '\\ufeff{\"x\":1}')"] });
  assert.deepEqual(bom.result, { ok: true, outputs: { x: 1 } });
});

// A script that writes `err` to stderr and `out` to stdout, then exits with 3.
const WRITE_AND_FAIL = ({ err = '', out = '' } = {}) => `process.stdout.write(${JSON.stringify(out)}); process.stderr.write(${JSON.stringify(err)}, () => process.exit(3));`;

test('a failed script: the end of its stderr follows the message, its stdout never; the log keeps both', async (t) => {
  const p = place(t);
  const { started, result } = await run(p, { command: [NODE, '-e', WRITE_AND_FAIL({ out: 'stdout says hello\n', err: 'Traceback\nValueError: no input.csv\n' })] });
  assert.equal(result.code, 'script_exit');
  assert.equal(result.message, `the script exited with code 3${STDERR_TAIL_LABEL}Traceback\nValueError: no input.csv`);
  assert.doesNotMatch(result.message, /stdout says hello/);
  const log = fs.readFileSync(started.paths.log, 'utf8');
  assert.match(log, /stdout says hello\n/);
  assert.match(log, /Traceback\nValueError: no input\.csv\n/);

  const quiet = await run(p, { command: [NODE, '-e', WRITE_AND_FAIL({ out: 'only stdout\n' })] });
  assert.equal(quiet.result.message, 'the script exited with code 3', 'no stderr: the message as before');
  const blank = await run(p, { command: [NODE, '-e', WRITE_AND_FAIL({ err: '\n  \n\t\n' })] });
  assert.equal(blank.result.message, 'the script exited with code 3', 'blank stderr: the message as before');
});

test('a failed script: its stderr tail keeps the last 20 lines and at most 2000 characters', async (t) => {
  const p = place(t);
  const many = Array.from({ length: 50 }, (_, index) => `line ${index + 1}`).join('\n');
  const lines = await run(p, { command: [NODE, '-e', WRITE_AND_FAIL({ err: `${many}\n` })] });
  const tail = lines.result.message.split(STDERR_TAIL_LABEL)[1];
  assert.equal(tail.split('\n').length, STDERR_TAIL_MAX_LINES);
  assert.equal(tail.split('\n')[0], 'line 31');
  assert.ok(tail.endsWith('line 50'));

  const long = await run(p, { command: [NODE, '-e', `${'process.stderr.write("x".repeat(9000));'} ${WRITE_AND_FAIL({ err: 'the end' })}`] });
  const longTail = long.result.message.split(STDERR_TAIL_LABEL)[1];
  assert.ok(long.result.message.length <= SCRIPT_ERROR_MESSAGE_MAX, `${long.result.message.length}`);
  assert.ok(longTail.length <= STDERR_TAIL_MAX_CHARS);
  assert.ok(longTail.endsWith('xxthe end'));

  const tailOf = stderrTail();
  for (let index = 0; index < 500; index += 1) tailOf.add(Buffer.from(`${'y'.repeat(199)}\n`));
  assert.equal(tailOf.text().length, STDERR_TAIL_MAX_CHARS, 'a stream of long lines: the character cap');
});

test('a failed script: secrets in its stderr come out redacted, control characters out, newline and tab kept', async (t) => {
  const p = place(t);
  const given = 'fake-secret-value-0001';
  const listed = await run(p, {
    command: [NODE, '-e', WRITE_AND_FAIL({ err: `auth failed for key ${given}\n\x1b[31mred\x1b[0m\x07 a\tb\r\n` })],
    secrets: [given],
  });
  assert.equal(listed.result.message, `the script exited with code 3${STDERR_TAIL_LABEL}auth failed for key [redacted]\nred a\tb`);
  assert.match(fs.readFileSync(listed.started.paths.log, 'utf8'), new RegExp(given), 'the log stays whole');

  const read = await run(p, { command: [NODE, '-e', WRITE_AND_FAIL({ err: `key ${given}` })], secrets: () => [given] });
  assert.equal(read.result.message, `the script exited with code 3${STDERR_TAIL_LABEL}key [redacted]`);
  // A secret cut by a control character, an escape code or a carriage return is still
  // found: what is taken out never joins it back together after the redaction.
  // A bare ESC before a letter of the secret (an escape code would take that letter), a
  // C1 CSI, colour and cursor codes, an OSC link.
  const cutters = ['\x07', '\x00', '\x1b', '\x1b[31m', '\x1b[2K', '\x1b]8;;https://example.com\x07', '\r', '\x85', '\x9b', '\x7f', '\x07\x1b\x00'];
  // Any 8 characters of the secret in a row (the redactor's shortest part) is a leak.
  const leaked = (text) => Array.from({ length: given.length - 7 }, (_, at) => given.slice(at, at + 8)).filter((part) => text.includes(part));
  const split = await run(p, {
    command: [NODE, '-e', WRITE_AND_FAIL({ err: cutters.map((cut) => `k=${given.slice(0, 9)}${cut}${given.slice(9)}`).join('\n') })],
    secrets: [given],
  });
  const splitTail = split.result.message.split(STDERR_TAIL_LABEL)[1];
  assert.deepEqual(leaked(splitTail), [], splitTail);
  assert.equal(splitTail.split('\n').length, cutters.length);
  assert.ok(splitTail.split('\n').every((line) => line.startsWith('k=') && line.includes('[redacted]')), splitTail);
  assert.doesNotMatch(splitTail, /[\x00-\x08\x0b-\x1f\x7f-\x9f]/, 'no control character is left');
  for (const at of [1, 5, 9, 15, given.length - 1]) {
    for (const cut of cutters) {
      const tailOf = stderrTail();
      tailOf.add(Buffer.from(`${given.slice(0, at)}${cut}${given.slice(at)}\n`));
      const shown = tailOf.text([given]);
      assert.deepEqual(leaked(shown), [], `${JSON.stringify(cut)} at ${at}: ${JSON.stringify(shown)}`);
      assert.match(shown, /\[redacted\]/, `${JSON.stringify(cut)} at ${at}: ${JSON.stringify(shown)}`);
    }
  }

  const unreadable = await run(p, { command: [NODE, '-e', WRITE_AND_FAIL({ err: `key ${given}` })], secrets: () => { throw new Error('no settings'); } });
  assert.equal(unreadable.result.message, 'the script exited with code 3', 'secrets that cannot be read: no tail');
});

test('a timed-out script: the end of its stderr follows the timeout message', async (t) => {
  const p = place(t);
  const body = 'process.stderr.write("waiting for the lock\\n"); setInterval(() => {}, 1000);';
  const started = await startScript({ dataDir: p.data, workspaceRoot: p.root, runId: 'run_1', stepId: 'stp_w', cwd: 'work', command: [NODE, '-e', body], timeoutMs: 1500 });
  const result = await started.done;
  assert.equal(result.code, 'timeout');
  assert.match(result.message, /processes were ended; its stderr ended with:\nwaiting for the lock$/);
});

test('result files: paths in the cwd or the run directory become refs; paths out of them fail the attempt', async (t) => {
  const p = place(t);
  fs.writeFileSync(path.join(p.work, 'mesh.glb'), 'glb-bytes');
  fs.mkdirSync(path.join(p.work, 'frames'));
  fs.writeFileSync(path.join(p.work, 'frames', 'a.png'), 'a');
  fs.writeFileSync(path.join(p.work, 'frames', 'b.png'), 'b');
  fs.writeFileSync(path.join(p.outside, 'secret.txt'), 'not yours');
  fs.symlinkSync(p.outside, path.join(p.work, 'out-link'), 'junction');
  const ports = [
    { name: 'mesh', type: 'model3d' },
    { name: 'frames', type: 'folder' },
    { name: 'sheet', type: 'image' },
    { name: 'shots', type: 'list', items: { type: 'image' } },
    { name: 'note', type: 'text' },
  ];
  const writeSheet = `require('node:fs').writeFileSync(require('node:path').join(process.env.OAR_RUN_DIR, 'sheet.png'), Buffer.from('${pngBytes(64, 32).toString('hex')}', 'hex'));`;
  const good = await run(p, {
    ports,
    command: [NODE, '-e', `${writeSheet} ${WRITE_RESULT({ mesh: 'mesh.glb', frames: 'frames', sheet: { path: '__RUN__/sheet.png', width: 10, height: 5, mime: 'image/gif' }, shots: ['frames/a.png', 'frames/b.png'], note: 'mesh.glb' })}`.replace('__RUN__', path.join(p.data, 'pipelines', 'runs', 'run_1').replaceAll('\\', '/'))],
  });
  assert.equal(good.result.ok, true, JSON.stringify(good.result));
  const { mesh, frames, sheet, shots, note } = good.result.outputs;
  assert.deepEqual(mesh, { relay: 'this', path: path.join(p.work, 'mesh.glb'), bytes: 9, sha256: createHash('sha256').update('glb-bytes').digest('hex'), mime: 'text/plain' });
  assert.deepEqual(frames, { relay: 'this', path: path.join(p.work, 'frames'), files: 2, extensions: ['png'] });
  assert.equal(sheet.path, path.join(p.data, 'pipelines', 'runs', 'run_1', 'sheet.png'));
  assert.deepEqual([sheet.width, sheet.height, sheet.mime], [64, 32, 'image/png'], 'measured, not the claimed 10 x 5 gif');
  assert.deepEqual(shots.map((shot) => path.basename(shot.path)), ['a.png', 'b.png']);
  assert.equal(note, 'mesh.glb', 'a text port is not a path');

  const refused = async (value, pattern) => {
    const { result } = await run(p, { ports, command: [NODE, '-e', WRITE_RESULT(value)] });
    assert.equal(result.ok, false, JSON.stringify(value));
    assert.equal(result.code, 'script_result');
    assert.match(result.message, pattern);
    assert.ok(result.findings.length >= 1);
  };
  await refused({ mesh: '../../outside/secret.txt' }, /mesh names .*outside the working directory and the run directory/);
  await refused({ mesh: path.join(p.outside, 'secret.txt') }, /outside/);
  await refused({ mesh: 'out-link/secret.txt' }, /outside/);
  await refused({ mesh: 'nope.glb' }, /does not exist/);
  await refused({ mesh: 'frames' }, /not a file/);
  await refused({ frames: 'mesh.glb' }, /not a folder/);
  await refused({ shots: ['frames/a.png', '../../outside/secret.txt'] }, /shots\[1\]/);
});

test('result files: a list of files written as items: image gets the same refs as items: { type: image }', async (t) => {
  const p = place(t);
  fs.writeFileSync(path.join(p.work, 'a.png'), pngBytes(2, 2));
  fs.writeFileSync(path.join(p.work, 'b.png'), pngBytes(3, 3));
  const runDir = path.join(p.data, 'pipelines', 'runs', 'run_1');
  const place2 = (items) => placeResultFiles({ shots: ['a.png', 'b.png'] }, [{ name: 'shots', type: 'list', items }], { cwd: p.work, runDir, relay: 'this' });
  const short = await place2('image');
  const long = await place2({ type: 'image' });
  assert.equal(short.ok, true, JSON.stringify(short));
  assert.deepEqual(short.outputs.shots.map((shot) => [shot.path, shot.mime]), [[path.join(p.work, 'a.png'), 'image/png'], [path.join(p.work, 'b.png'), 'image/png']]);
  assert.deepEqual(short, long);
  // The shorthand is checked as the long form is: a path out of the cwd fails.
  const out = await placeResultFiles({ shots: ['../../outside/x.png'] }, [{ name: 'shots', type: 'list', items: 'image' }], { cwd: p.work, runDir, relay: 'this' });
  assert.equal(out.ok, false);
  assert.match(out.problems[0], /^shots\[0\] /);
});

test('result files: type and dimensions are measured, never the result\'s claims; a claimed width or type does not pass a port\'s limits', async (t) => {
  const p = place(t);
  fs.writeFileSync(path.join(p.work, 'big.png'), pngBytes(64, 32));
  fs.writeFileSync(path.join(p.work, 'fake.png'), Buffer.from([0x00, 0x6e, 0x6f, 0xfe, 0x80]));
  const runDir = path.join(p.data, 'pipelines', 'runs', 'run_1');
  const ports = [{ name: 'big', type: 'image' }, { name: 'fake', type: 'image' }];
  const outputs = { big: { path: 'big.png', width: 10, height: 5, mime: 'image/gif', seconds: 3 }, fake: { path: 'fake.png', mime: 'image/png', width: 10, height: 10 } };
  const placed = await placeResultFiles(outputs, ports, { cwd: p.work, runDir, relay: 'this' });
  assert.equal(placed.ok, true, JSON.stringify(placed));
  const { big, fake } = placed.outputs;
  // Only the length the relay cannot measure stays as claimed.
  assert.deepEqual([big.mime, big.width, big.height, big.seconds], ['image/png', 64, 32, 3]);
  assert.deepEqual([fake.mime, fake.width, fake.height], [undefined, undefined, undefined]);
  const misfit = (port, value) => checkPortValue(port, value).map((problem) => problem.message).join('; ');
  assert.match(misfit({ name: 'big', type: 'image', constraints: { maxWidth: 32 } }, big), /width is 64, above the 32 allowed/);
  assert.match(misfit({ name: 'fake', type: 'image', constraints: { mime: 'image/png' } }, fake), /unknown media type/);
});

test('timeout: the whole process tree is ended and the attempt fails with timeout', async (t) => {
  const p = place(t);
  const pidFile = path.join(p.work, 'child.pid');
  const parent = p.script('parent.js', `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
    console.log('started', child.pid);
    setInterval(() => {}, 1000);
  `);
  const started = await startScript({ dataDir: p.data, workspaceRoot: p.root, runId: 'run_1', stepId: 'stp_t', cwd: 'work', command: [NODE, parent], timeoutMs: 1500 });
  assert.equal(started.ok, true);
  const result = await started.done;
  assert.equal(result.code, 'timeout', JSON.stringify(result));
  assert.match(result.message, /processes were ended/);
  const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(childPid > 0);
  assert.equal(await gone(started.pid), true, 'the script is gone');
  assert.equal(await gone(childPid), true, 'the process it started is gone too');
  assert.match(fs.readFileSync(started.paths.log, 'utf8'), /\(timeout\)\n$/);
});

test('cancel: kill ends the process tree and the attempt is cancelled', async (t) => {
  const p = place(t);
  const pidFile = path.join(p.work, 'child.pid');
  const parent = p.script('parent.js', `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
    setInterval(() => {}, 1000);
  `);
  const started = await startScript({ dataDir: p.data, workspaceRoot: p.root, runId: 'run_1', stepId: 'stp_c', cwd: 'work', command: [NODE, parent] });
  assert.equal(started.ok, true);
  const until = Date.now() + 10_000;
  while (!fs.existsSync(pidFile) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
  const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
  started.kill('cancelled');
  const result = await started.done;
  assert.equal(result.code, 'cancelled');
  assert.equal(await gone(childPid), true, 'the process it started is gone too');
});

test('process probe: the start time per system, alive with EPERM, and a tree kill by the pid only', async () => {
  const stat = '4242 (a (b) c) S 1 4242 4242 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 987654 1000 10';
  assert.equal(statStartTicks(stat), '987654');
  assert.equal(statStartTicks('garbage'), null);
  assert.equal(statStartTicks('1 (x) S 1'), null);

  const files = { '/proc/7/stat': stat, '/proc/sys/kernel/random/boot_id': 'boot-1\n' };
  const linux = createProcessProbe({ platform: 'linux', readFileImpl: async (file) => { if (!(file in files)) throw new Error('ENOENT'); return files[file]; } });
  assert.equal(await linux.startedAt(7), 'linux:boot-1:987654');
  assert.equal(await linux.startedAt(8), null, 'a pid without /proc entry');
  assert.equal(await linux.startedAt(0), null);

  const asked = [];
  const exec = (answer) => (file, args, options, done) => { asked.push([file, args.at(-1)]); done(answer ? null : new Error('no'), answer); };
  const windows = createProcessProbe({ platform: 'win32', execFileImpl: exec('2026-12-18T08:00:00.1234567Z\r\n') });
  assert.equal(await windows.startedAt(7), 'win32:2026-12-18T08:00:00.1234567Z');
  assert.match(asked.at(-1)[1], /ProcessId=7'/);
  assert.equal(await createProcessProbe({ platform: 'win32', execFileImpl: exec('') }).startedAt(7), null);
  assert.equal(await createProcessProbe({ platform: 'darwin', execFileImpl: exec('Fri Dec 18  08:00:00 2026\n') }).startedAt(7), 'ps:Fri Dec 18 08:00:00 2026');

  const signals = [];
  const kill = (outcome) => (pid, signal) => {
    signals.push([pid, signal]);
    const code = outcome(pid, signal);
    if (code) throw Object.assign(new Error(code), { code });
  };
  const posix = createProcessProbe({ platform: 'linux', killImpl: kill((pid) => (pid === 7 ? 'ESRCH' : pid === 8 ? 'EPERM' : null)) });
  assert.equal(posix.alive(8), true, 'EPERM: it is there, only not ours');
  assert.equal(posix.alive(7), true, 'the leader is gone but its group lives');
  assert.equal(posix.alive(-1), false);
  signals.length = 0;
  assert.equal(await posix.killTree(9), true);
  assert.deepEqual(signals, [[-9, 'SIGKILL']], 'the group, by the stored pid');
  const noGroup = createProcessProbe({ platform: 'linux', killImpl: kill((pid) => (pid < 0 ? 'ESRCH' : null)) });
  signals.length = 0;
  assert.equal(await noGroup.killTree(9), true);
  assert.deepEqual(signals, [[-9, 'SIGKILL'], [9, 'SIGKILL']]);

  const spawned = [];
  const win = createProcessProbe({
    platform: 'win32',
    killImpl: kill(() => 'ESRCH'),
    spawnImpl: (file, args) => {
      spawned.push([file, ...args]);
      const handlers = {};
      setImmediate(() => handlers.exit?.(0));
      return { on: (name, fn) => { handlers[name] = fn; } };
    },
  });
  assert.equal(win.alive(7), false, 'no group check on Windows');
  assert.equal(await win.killTree(7), true);
  assert.deepEqual(spawned, [['taskkill', '/PID', '7', '/T', '/F']]);
});

test('process probe on this system: a running script has a stable start time; killTree ends it and the process it started', async (t) => {
  const p = place(t);
  const pidFile = path.join(p.work, 'child.pid');
  const parent = p.script('parent.js', `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
    setInterval(() => {}, 1000);
  `);
  const started = await startScript({ dataDir: p.data, workspaceRoot: p.root, runId: 'run_1', stepId: 'stp_p', cwd: 'work', command: [NODE, parent] });
  assert.equal(started.ok, true);
  const until = Date.now() + 10_000;
  while (!fs.existsSync(pidFile) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
  const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
  const probe = createProcessProbe();
  assert.equal(probe.alive(started.pid), true);
  const first = await probe.startedAt(started.pid);
  assert.ok(first, 'the start time can be read');
  assert.equal(await probe.startedAt(started.pid), first, 'and it is the same when read again');
  assert.equal(await probe.killTree(started.pid), true);
  await started.done;
  assert.equal(await gone(started.pid), true, 'the script is gone');
  assert.equal(await gone(childPid), true, 'the process it started is gone too');
  assert.equal(probe.alive(started.pid), false);
  assert.equal(await probe.startedAt(started.pid), null, 'a gone pid has no start time');
});
