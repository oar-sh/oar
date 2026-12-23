import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { SCRIPT_PROGRAMS } from '../../shared/pipeline-local-segments.mjs';
import {
  SCRIPT_PROGRAM_TABLE,
  cmdCommand,
  envPath,
  findExecutable,
  resolveScriptProgram,
  scriptFileContent,
  scriptProgramsFound,
  scriptsDirOf,
  writeScriptFiles,
} from './pipeline-script-files.mjs';
import { scriptEnv, scriptPaths, startScript } from './pipeline-script-runner.mjs';

// A stored script's program, looked for in a fake PATH on both platforms, and
// the files a step writes for it, through the real runner.

const PS_FLAGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'];
const POSIX_ENV = { PATH: '/opt/bin:/usr/bin' };
const WIN_ENV = { Path: 'C:\\Tools;"C:\\Windows\\System32"' };
const NODE = '/relay/node';
const posix = (...files) => ({ platform: 'linux', env: POSIX_ENV, execPath: NODE, isFile: (file) => files.includes(file) });
const win = (...files) => ({ platform: 'win32', env: WIN_ENV, execPath: 'C:\\relay\\node.exe', isFile: (file) => files.includes(file) });
const program = (options, extra) => resolveScriptProgram({ ...options, ...extra });

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-script-files-'));
  t.after(() => {
    for (const entry of walk(dir)) try { fs.chmodSync(entry, 0o700); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}
function walk(dir) {
  const out = [dir];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) out.push(...walk(path.join(dir, entry.name)));
  return out;
}

test('the table: python, bash, powershell and cmd per platform; node is the relay\'s own', () => {
  assert.deepEqual(Object.keys(SCRIPT_PROGRAM_TABLE).sort(), ['bash', 'cmd', 'powershell', 'python']);
  assert.deepEqual(SCRIPT_PROGRAMS.filter((name) => !SCRIPT_PROGRAM_TABLE[name]), ['auto', 'node']);
});

test('POSIX: each row of the table with a fake PATH', () => {
  assert.deepEqual(program(posix('/usr/bin/python3', '/usr/bin/python'), { program: 'python', name: 'a.py' }), { ok: true, argv: ['/usr/bin/python3'], cmd: false });
  assert.deepEqual(program(posix('/opt/bin/python'), { program: 'python', name: 'a.py' }).argv, ['/opt/bin/python'], 'python when there is no python3');
  // The first folder of the PATH wins.
  assert.deepEqual(program(posix('/opt/bin/python3', '/usr/bin/python3'), { program: 'auto', name: 'a.py' }).argv, ['/opt/bin/python3']);
  assert.deepEqual(program(posix('/usr/bin/bash'), { program: 'auto', name: 'a.sh' }).argv, ['/usr/bin/bash']);
  assert.deepEqual(program(posix('/usr/bin/bash'), { program: 'auto', name: 'a.bash' }).argv, ['/usr/bin/bash']);
  for (const name of ['a.js', 'a.mjs', 'a.cjs']) assert.deepEqual(program(posix(), { program: 'auto', name }).argv, [NODE], name);
  assert.deepEqual(program(posix('/usr/bin/pwsh'), { program: 'auto', name: 'a.ps1' }).argv, ['/usr/bin/pwsh', ...PS_FLAGS]);
  assert.deepEqual(program(posix('/usr/bin/powershell'), { program: 'powershell', name: 'a.ps1' }), {
    ok: false, code: 'script_program', message: 'program powershell was not found on this relay (looked for pwsh in the PATH of a script step)',
  }, 'powershell itself only on Windows');
  assert.deepEqual(program(posix(), { program: 'cmd', name: 'a.cmd' }), { ok: false, code: 'script_program', message: 'program cmd runs on Windows only' });
  assert.equal(program(posix(), { program: 'auto', name: 'a.bat' }).code, 'script_program');
});

test('Windows: each row of the table with a fake PATH (Path in any case, quoted folders, .com then .exe)', () => {
  assert.deepEqual(program(win('C:\\Tools\\py.exe', 'C:\\Tools\\python.exe'), { program: 'auto', name: 'a.py' }).argv, ['C:\\Tools\\py.exe', '-3']);
  assert.deepEqual(program(win('C:\\Tools\\python.exe'), { program: 'python', name: 'a.py' }).argv, ['C:\\Tools\\python.exe'], 'python when there is no py');
  assert.deepEqual(program(win('C:\\Tools\\py.com', 'C:\\Tools\\py.exe'), { program: 'python', name: 'a.py' }).argv, ['C:\\Tools\\py.com', '-3']);
  assert.match(program(win('C:\\Tools\\bash.exe'), { program: 'auto', name: 'a.sh' }).message, /on Windows auto never picks bash/);
  assert.deepEqual(program(win('C:\\Tools\\bash.exe'), { program: 'bash', name: 'a.sh' }).argv, ['C:\\Tools\\bash.exe'], 'bash when chosen');
  assert.deepEqual(program(win(), { program: 'auto', name: 'a.mjs' }).argv, ['C:\\relay\\node.exe']);
  assert.deepEqual(program(win('C:\\Tools\\pwsh.exe', 'C:\\Windows\\System32\\powershell.exe'), { program: 'auto', name: 'a.ps1' }).argv, ['C:\\Tools\\pwsh.exe', ...PS_FLAGS]);
  assert.deepEqual(program(win('C:\\Windows\\System32\\powershell.exe'), { program: 'powershell', name: 'a.ps1' }).argv, ['C:\\Windows\\System32\\powershell.exe', ...PS_FLAGS]);
  assert.deepEqual(program(win('C:\\Windows\\System32\\cmd.exe'), { program: 'auto', name: 'a.cmd' }), { ok: true, argv: ['C:\\Windows\\System32\\cmd.exe', '/d', '/s', '/c'], cmd: true });
  assert.deepEqual(program(win('C:\\Windows\\System32\\cmd.exe'), { program: 'auto', name: 'a.bat' }).cmd, true);
  assert.equal(program(win(), { program: 'auto', name: 'tool', shebang: true }).code, 'script_program', 'no #! program on Windows');
});

test('not found: script_program with what was looked for', () => {
  assert.deepEqual(program(posix(), { program: 'auto', name: 'a.py' }), {
    ok: false, code: 'script_program', message: 'program python was not found on this relay (looked for python3, python in the PATH of a script step)',
  });
  assert.equal(program(win(), { program: 'python', name: 'a.py' }).message, 'program python was not found on this relay (looked for py, python in the PATH of a script step)');
  assert.equal(program(win(), { program: 'powershell', name: 'a.ps1' }).message, 'program powershell was not found on this relay (looked for pwsh, powershell in the PATH of a script step)');
  assert.equal(program(win(), { program: 'cmd', name: 'a.cmd' }).message, 'program cmd was not found on this relay (looked for cmd in the PATH of a script step)');
  assert.equal(program({ ...posix('/usr/bin/python3'), env: {} }, { program: 'python', name: 'a.py' }).code, 'script_program', 'no PATH, nothing found');
});

test('the own list: its program looked for like the others, its arguments kept; a relative path is the working directory\'s', () => {
  assert.deepEqual(program(posix('/usr/bin/python3'), { program: ['python3', '-I'], name: 'a.py' }), { ok: true, argv: ['/usr/bin/python3', '-I'], cmd: false });
  assert.deepEqual(program(posix('/home/dev/venv/bin/python'), { program: ['/home/dev/venv/bin/python'], name: 'x' }).argv, ['/home/dev/venv/bin/python']);
  assert.deepEqual(program(posix(), { program: ['/home/dev/venv/bin/python'], name: 'x' }), {
    ok: false, code: 'script_program', message: 'program /home/dev/venv/bin/python was not found on this relay (looked for /home/dev/venv/bin/python in the PATH of a script step)',
  });
  assert.deepEqual(program(posix(), { program: ['venv/bin/python', '-u'], name: 'x' }).argv, ['venv/bin/python', '-u']);
  assert.deepEqual(program(win('C:\\Tools\\uv.exe'), { program: ['uv', 'run'], name: 'a.py' }).argv, ['C:\\Tools\\uv.exe', 'run']);
  assert.equal(program(posix(), { program: ['nope'], name: 'a.py' }).message, 'program nope was not found on this relay (looked for nope in the PATH of a script step)');
});

test('#!: on POSIX a file with another ending and a #! line is its own program; without one auto asks for a program', () => {
  assert.deepEqual(program(posix(), { program: 'auto', name: 'tool', shebang: true }), { ok: true, argv: [], cmd: false });
  assert.deepEqual(program(posix(), { program: 'auto', name: 'tool.rb', shebang: true }).argv, []);
  assert.deepEqual(program(posix(), { program: 'auto', name: 'tool' }), { ok: false, code: 'script_program', message: 'choose a program for tool' });
  // A known ending wins over the #! line.
  assert.deepEqual(program(posix('/usr/bin/python3'), { program: 'auto', name: 'a.py', shebang: true }).argv, ['/usr/bin/python3']);
});

test('findExecutable on a real folder: only an executable file counts on POSIX; envPath reads Path on Windows', { skip: process.platform === 'win32' }, (t) => {
  const dir = tempDir(t);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'python3'), '#!/bin/sh\n', { mode: 0o600 });
  fs.mkdirSync(path.join(bin, 'python'));
  fs.writeFileSync(path.join(bin, 'pwsh'), '#!/bin/sh\n', { mode: 0o755 });
  const env = { PATH: `relative:${bin}` };
  assert.equal(findExecutable('python3', { platform: 'linux', env }), null, 'not executable');
  assert.equal(findExecutable('python', { platform: 'linux', env }), null, 'a folder');
  assert.equal(findExecutable('pwsh', { platform: 'linux', env }), path.join(bin, 'pwsh'));
  assert.deepEqual(scriptProgramsFound({ platform: 'linux', env, execPath: '/opt/node/bin/node' }), {
    auto: { found: null }, python: { found: null }, bash: { found: null }, node: { found: 'node' }, powershell: { found: 'pwsh' }, cmd: { found: null },
  });
  assert.equal(envPath({ Path: 'a' }, 'win32'), 'a');
  assert.equal(envPath({ Path: 'a' }, 'linux'), '');
});

test('scriptProgramsFound: one key per program, the name that was found', () => {
  const found = scriptProgramsFound(win('C:\\Tools\\py.exe', 'C:\\Windows\\System32\\cmd.exe', 'C:\\Windows\\System32\\powershell.exe'));
  assert.deepEqual(Object.keys(found), SCRIPT_PROGRAMS);
  assert.deepEqual(found, {
    auto: { found: null }, python: { found: 'py' }, bash: { found: null }, node: { found: 'node' }, powershell: { found: 'powershell' }, cmd: { found: 'cmd' },
  });
  assert.deepEqual(scriptProgramsFound(posix('/usr/bin/python', '/usr/bin/bash')), {
    auto: { found: null }, python: { found: 'python' }, bash: { found: 'bash' }, node: { found: 'node' }, powershell: { found: null }, cmd: { found: null },
  });
});

test('node answers found "node", whatever the relay\'s own executable is called', () => {
  for (const execPath of ['/opt/oar/bin/oar-runtime', 'C:\\OAR\\relay.exe', '']) {
    assert.deepEqual(scriptProgramsFound({ ...posix(), execPath }).node, { found: 'node' }, execPath);
    assert.deepEqual(scriptProgramsFound({ ...win(), execPath }).node, { found: 'node' }, execPath);
  }
});

test('a program list whose program is cmd runs as cmd on Windows: cmd or cmd.exe, any case, with or without a folder', () => {
  const cmd = 'C:\\Windows\\System32\\cmd.exe';
  for (const first of ['cmd', 'CMD.EXE', 'Cmd', cmd, 'C:/Windows/System32/cmd.exe']) {
    const found = program({ ...win(), isFile: () => true }, { program: [first, '/d', '/c'], name: 'a.cmd' });
    assert.equal(found.cmd, true, first);
  }
  assert.equal(program(win('C:\\Tools\\cmdx.exe'), { program: ['C:\\Tools\\cmdx.exe'], name: 'a.cmd' }).cmd, false);
  assert.equal(program(win('C:\\Tools\\cmd.exe.bak'), { program: ['C:\\Tools\\cmd.exe.bak'], name: 'a.cmd' }).cmd, false);
  // Another program called cmd on POSIX is no cmd.exe.
  assert.equal(program(posix('/usr/local/bin/cmd'), { program: ['/usr/local/bin/cmd'], name: 'a.cmd' }).cmd, false);
});

test('the line cmd reads: /d /s /c, each part in quotes, all of them in one more pair; a trailing backslash stays', () => {
  const cmd = 'C:\\Windows\\System32\\cmd.exe';
  assert.deepEqual(cmdCommand([cmd, '/d', '/s', '/c'], ['C:\\OAR data\\runs\\r\\s.scripts\\go.cmd', 'two words', 'C:\\out dir\\', 'plain']), [
    cmd, '/d', '/s', '/c', '""C:\\OAR data\\runs\\r\\s.scripts\\go.cmd" "two words" "C:\\out dir\\" "plain""',
  ]);
  // A list's own arguments go as they are (quoted when they hold a space); the outer pair only right after /c or /k.
  assert.deepEqual(cmdCommand(['cmd.exe', '/d', '/C'], ['C:\\d\\go.cmd']), ['cmd.exe', '/d', '/C', '""C:\\d\\go.cmd""']);
  assert.deepEqual(cmdCommand(['cmd.exe', '/k'], ['C:\\d\\go.cmd']), ['cmd.exe', '/k', '""C:\\d\\go.cmd""']);
  assert.deepEqual(cmdCommand(['cmd.exe', '/d', '/c', 'call'], ['C:\\d\\go.cmd', 'x']), ['cmd.exe', '/d', '/c', 'call', '"C:\\d\\go.cmd" "x"']);
  assert.deepEqual(cmdCommand(['cmd.exe', '/d', '/c', 'my tool'], ['C:\\go.cmd']), ['cmd.exe', '/d', '/c', '"my tool"', '"C:\\go.cmd"']);
});

test('the runner spawns a built cmd line as it is on Windows only: windowsVerbatimArguments and the program in quotes', async (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'ws'));
  const { EventEmitter } = await import('node:events');
  const spawned = [];
  const start = (platform, verbatim) => startScript({
    dataDir: path.join(dir, 'data'), workspaceRoot: path.join(dir, 'ws'), runId: 'run_1', stepId: `stp_${spawned.length}`,
    command: ['C:\\Windows\\System32\\cmd.exe', '/d', '/s', '/c', '""C:\\a b\\go.cmd" "x y""'], verbatim, platform, scriptJob: null,
    spawnImpl: (file, args, options) => {
      const child = Object.assign(new EventEmitter(), { pid: 7, stdout: new EventEmitter(), stderr: new EventEmitter() });
      spawned.push({ file, args, options, child });
      return child;
    },
  });
  for (const [platform, verbatim] of [['win32', true], ['win32', false], ['linux', true]]) {
    const started = await start(platform, verbatim);
    assert.equal(started.ok, true, started.message);
    spawned.at(-1).child.emit('close', 0, null);
    await started.done;
  }
  assert.deepEqual(spawned[0].args, ['/d', '/s', '/c', '""C:\\a b\\go.cmd" "x y""']);
  assert.equal(spawned[0].options.windowsVerbatimArguments, true);
  assert.equal(spawned[0].options.argv0, '"C:\\Windows\\System32\\cmd.exe"');
  for (const other of spawned.slice(1)) {
    assert.equal(Object.hasOwn(other.options, 'windowsVerbatimArguments'), false);
    assert.equal(Object.hasOwn(other.options, 'argv0'), false);
  }
});

test('file content: as stored, CRLF for .cmd and .bat, a BOM for .ps1', () => {
  assert.equal(scriptFileContent('a.py', 'x\n\ny\n\n'), 'x\n\ny\n\n');
  assert.equal(scriptFileContent('a.cmd', '@echo off\necho hi\n'), '@echo off\r\necho hi\r\n');
  assert.equal(scriptFileContent('a.BAT', 'a\nb'), 'a\r\nb');
  assert.equal(scriptFileContent('a.ps1', 'Write-Output 1\n'), '\uFEFFWrite-Output 1\n');
  assert.equal(scriptFileContent('a.ps1', '\uFEFFx'), '\uFEFFx');
});

// A node script that writes its arguments and its own path as the result.
const ECHO = "import fs from 'node:fs';\nfs.writeFileSync(process.env.OAR_STEP_OUTPUTS, JSON.stringify({ argv: process.argv.slice(2), self: process.argv[1] }));\n";

async function run(dir, stepId, scripts, { command, runId = 'run_1' } = {}) {
  const started = await startScript({
    dataDir: path.join(dir, 'data'),
    workspaceRoot: path.join(dir, 'ws'),
    runId,
    stepId,
    command: command || [process.execPath, path.join(scriptPaths(path.join(dir, 'data'), runId, stepId).scripts, 'echo.mjs'), 'one', 'two words'],
    scripts,
    ports: [{ name: 'argv', type: 'json' }, { name: 'self', type: 'text' }],
    scriptJob: null,
  });
  if (!started.ok) return started;
  return { ...(await started.done), paths: started.paths };
}

test('the runner writes the run\'s scripts byte for byte, BOM and CRLF where due, mode 0700, and the step runs one of them', async (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'ws'));
  const code = 'print("grüße ✓")\n\n\tindent  \n\n';
  const result = await run(dir, 'stp_1', [
    { name: 'echo.mjs', code: ECHO },
    { name: 'room.py', code },
    { name: 'go.cmd', code: '@echo off\necho %1\n' },
    { name: 'go.ps1', code: 'Write-Output $args\n' },
  ]);
  assert.equal(result.ok, true, result.message);
  const folder = scriptsDirOf(path.join(dir, 'data', 'pipelines', 'runs', 'run_1'), 'stp_1');
  assert.equal(result.paths.scripts, folder);
  assert.deepEqual(result.outputs.argv, ['one', 'two words']);
  assert.equal(result.outputs.self, path.join(folder, 'echo.mjs'));
  assert.deepEqual(fs.readFileSync(path.join(folder, 'room.py')), Buffer.from(code, 'utf8'));
  assert.deepEqual(fs.readFileSync(path.join(folder, 'go.cmd')), Buffer.from('@echo off\r\necho %1\r\n', 'utf8'));
  assert.deepEqual([...fs.readFileSync(path.join(folder, 'go.ps1')).subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(folder, 'room.py')).mode & 0o777, 0o700); // host-platform: file modes are the disk's
  assert.deepEqual(fs.readdirSync(folder).sort(), ['echo.mjs', 'go.cmd', 'go.ps1', 'room.py']);
});

test('a new attempt rewrites the folder: a changed file is new, one the run no longer keeps is gone', async (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'ws'));
  assert.equal((await run(dir, 'stp_1', [{ name: 'echo.mjs', code: ECHO }, { name: 'a.py', code: 'one\n' }, { name: 'old.sh', code: 'x' }])).ok, true);
  const folder = scriptPaths(path.join(dir, 'data'), 'run_1', 'stp_1').scripts;
  fs.writeFileSync(path.join(folder, 'stray.txt'), 'left by the script');
  assert.equal((await run(dir, 'stp_1', [{ name: 'echo.mjs', code: ECHO }, { name: 'a.py', code: 'two\n' }])).ok, true);
  assert.equal(fs.readFileSync(path.join(folder, 'a.py'), 'utf8'), 'two\n');
  assert.deepEqual(fs.readdirSync(folder).sort(), ['a.py', 'echo.mjs']);
});

test('two steps running at the same time do not share a folder', async (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'ws'));
  const [a, b] = await Promise.all([
    run(dir, 'stp_a', [{ name: 'echo.mjs', code: ECHO }, { name: 'x.py', code: 'a\n' }]),
    run(dir, 'stp_b', [{ name: 'echo.mjs', code: ECHO }, { name: 'x.py', code: 'b\n' }]),
  ]);
  assert.equal(a.ok && b.ok, true);
  assert.notEqual(a.paths.scripts, b.paths.scripts);
  assert.equal(fs.readFileSync(path.join(a.paths.scripts, 'x.py'), 'utf8'), 'a\n');
  assert.equal(fs.readFileSync(path.join(b.paths.scripts, 'x.py'), 'utf8'), 'b\n');
});

test('a step without stored scripts writes no scripts folder', async (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'ws'));
  const echo = path.join(dir, 'echo.mjs');
  fs.writeFileSync(echo, ECHO);
  const result = await run(dir, 'stp_1', null, { command: [process.execPath, echo] });
  assert.equal(result.ok, true, result.message);
  assert.equal(fs.existsSync(result.paths.scripts), false);
});

test('a scripts folder that cannot be written: script_start, nothing runs', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'ws'));
  const folder = scriptPaths(path.join(dir, 'data'), 'run_1', 'stp_1').scripts;
  // A folder inside it that cannot be emptied: the folder cannot be removed and written fresh.
  fs.mkdirSync(path.join(folder, 'locked'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'locked', 'f'), 'x');
  fs.chmodSync(path.join(folder, 'locked'), 0o500);
  const result = await run(dir, 'stp_1', [{ name: 'echo.mjs', code: ECHO }]);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'script_start');
  assert.match(result.message, /^the scripts folder could not be written: /);
  assert.equal(fs.existsSync(path.join(dir, 'data', 'pipelines', 'runs', 'run_1', 'stp_1.log')), false, 'nothing started');
});

test('writeScriptFiles refuses a name that is no script name', async (t) => {
  const dir = tempDir(t);
  await assert.rejects(writeScriptFiles(path.join(dir, 's'), [{ name: '../x.py', code: '' }]), /a script name has no \.\./);
  assert.equal(fs.existsSync(path.join(dir, 'x.py')), false);
});

// -- on a real host -------------------------------------------------------------------

// The step's scripts folder is a link (POSIX: a symlink, Windows: a junction) to a folder outside.
test('a link at the scripts folder is removed, not followed: the folder it points to keeps its content', async (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'ws'));
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'mine');
  const folder = scriptPaths(path.join(dir, 'data'), 'run_1', 'stp_1').scripts;
  fs.mkdirSync(path.dirname(folder), { recursive: true });
  fs.symlinkSync(outside, folder, process.platform === 'win32' ? 'junction' : 'dir'); // host-platform: a junction is Windows' own link
  const result = await run(dir, 'stp_1', [{ name: 'echo.mjs', code: ECHO }]);
  assert.equal(result.ok, true, result.message);
  assert.equal(fs.lstatSync(folder).isSymbolicLink(), false);
  assert.deepEqual(fs.readdirSync(folder), ['echo.mjs']);
  assert.deepEqual(fs.readdirSync(outside), ['keep.txt']);
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'mine');
});

const windowsOnly = { skip: process.platform !== 'win32' }; // host-platform: the programs and files of a Windows host
const HOST_ENV = scriptEnv(process.env);

// A stored script run as a step runs it: its program found in the step's PATH, cmd's line built here.
async function runStored(dir, { name, code, program = 'auto', args = [], ports, dataDir = path.join(dir, 'data') }) {
  const found = resolveScriptProgram({ program, name, env: HOST_ENV });
  if (!found.ok) return found;
  const file = path.join(scriptPaths(dataDir, 'run_1', 'stp_1').scripts, name);
  const command = found.cmd ? cmdCommand(found.argv, [file, ...args]) : [...found.argv, file, ...args];
  const started = await startScript({
    dataDir, workspaceRoot: path.join(dir, 'ws'), runId: 'run_1', stepId: 'stp_1', command, verbatim: found.cmd,
    scripts: [{ name, code }], ports, scriptJob: null,
  });
  if (!started.ok) return started;
  return { ...(await started.done), argv: found.argv };
}

test('Windows: a .ps1 with a non-ASCII text, read by Windows PowerShell (5.1), keeps it (the BOM)', windowsOnly, async (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'ws'));
  const code = "$word = 'grüße ✓'\n[System.IO.File]::WriteAllText($env:OAR_STEP_OUTPUTS, (@{ word = $word; n = $word.Length } | ConvertTo-Json -Compress))\n";
  const result = await runStored(dir, { name: 'word.ps1', code, program: ['powershell', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'], ports: [{ name: 'word', type: 'text' }, { name: 'n', type: 'number' }] });
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(result.outputs, { word: 'grüße ✓', n: 7 });
});

test('Windows: a .cmd written with CRLF runs through cmd with a data folder and arguments with spaces and a trailing backslash', windowsOnly, async (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'ws'));
  const code = [
    '@echo off',
    'set OK=no',
    'if "%~2"=="C:\\out dir\\" set OK=yes',
    'goto :write',
    'echo never',
    ':write',
    '>"%OAR_STEP_OUTPUTS%" echo {"one":"%~1","ok":"%OK%","count":"%~3"}',
    '',
  ].join('\n');
  const dataDir = path.join(dir, 'data folder');
  const result = await runStored(dir, { name: 'go.cmd', code, args: ['two words', 'C:\\out dir\\', 'x'], dataDir, ports: [{ name: 'one', type: 'text' }, { name: 'ok', type: 'text' }, { name: 'count', type: 'text' }] });
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(result.outputs, { one: 'two words', ok: 'yes', count: 'x' });
  assert.ok(fs.readFileSync(path.join(scriptPaths(dataDir, 'run_1', 'stp_1').scripts, 'go.cmd'), 'utf8').includes('@echo off\r\nset OK=no\r\n'));
});

test('Windows: python runs as py -3 when the launcher is there', windowsOnly, async (t) => {
  const launcher = findExecutable('py', { env: HOST_ENV });
  if (!launcher) return t.skip('no py launcher on this host');
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'ws'));
  const code = "import json, os, sys\nopen(os.environ['OAR_STEP_OUTPUTS'], 'w').write(json.dumps({'major': sys.version_info[0], 'arg': sys.argv[1]}))\n";
  const result = await runStored(dir, { name: 'v.py', code, args: ['two words'], ports: [{ name: 'major', type: 'number' }, { name: 'arg', type: 'text' }] });
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(result.argv, [launcher, '-3']);
  assert.deepEqual(result.outputs, { major: 3, arg: 'two words' });
});

test('Windows: a bare name finds .com before .exe, in a Path of any case', windowsOnly, (t) => {
  const dir = tempDir(t);
  const bin = path.join(dir, 'b i n');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'tool.exe'), '');
  assert.equal(findExecutable('tool', { env: { pAtH: `"${bin}"` } }), path.join(bin, 'tool.exe'));
  fs.writeFileSync(path.join(bin, 'tool.com'), '');
  assert.equal(findExecutable('tool', { env: { PATH: bin } }), path.join(bin, 'tool.com'));
  assert.equal(findExecutable('tool', { env: { Path: `C:\\nowhere;${bin}` } }), path.join(bin, 'tool.com'));
  assert.equal(findExecutable('tool.exe', { env: { path: bin } }), path.join(bin, 'tool.exe'));
  // The host's own cmd, through a Path spelled otherwise.
  const pathKey = Object.keys(process.env).find((name) => name.toUpperCase() === 'PATH');
  const found = resolveScriptProgram({ program: 'cmd', name: 'a.cmd', env: { pATh: process.env[pathKey] } });
  assert.equal(found.ok, true, found.message);
  assert.match(path.basename(found.argv[0]), /^cmd\.exe$/i);
});
