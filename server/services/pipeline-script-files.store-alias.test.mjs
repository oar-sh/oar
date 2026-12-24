import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { envPath, findExecutable, isAppExecutionAlias, defaultIsFile, resolveScriptProgram, scriptProgramsFound } from './pipeline-script-files.mjs';
import { scriptEnv, scriptPaths, startScript } from './pipeline-script-runner.mjs';

// Windows: a program from the Microsoft Store is an app-execution alias in
// the WindowsApps folder. stat cannot open it (EACCES), readlink answers the
// packaged program (and fails on anything that is no link). A fake fs with
// each kind.

const ALIASES = 'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps';
const PACKAGES = 'C:\\Program Files\\WindowsApps';
const STORE_PYTHON = `${PACKAGES}\\Example.Python.3_3.0.0.0_x64__abc\\python3.exe`;
const PLACEHOLDER = `${PACKAGES}\\Example.AppInstaller_1.0.0.0_x64__abc\\AppInstallerPythonRedirector.exe`;

const errorOf = (code) => Object.assign(new Error(code), { code });
const statOf = ({ file = false, dir = false } = {}) => ({ isFile: () => file, isDirectory: () => dir });

/** entries: path → file | dir | { alias: target } | { link: target, statError, readlinkError } | { noExec } (a file without the execute bit) */
function fakeFs(entries) {
  const calls = [];
  const entry = (file) => {
    if (!Object.hasOwn(entries, file)) throw errorOf('ENOENT');
    return entries[file];
  };
  return {
    calls,
    statSync(file) {
      calls.push(['stat', file]);
      const found = entry(file);
      if (found === 'file' || found.noExec) return statOf({ file: true });
      if (found === 'dir') return statOf({ dir: true });
      if (found.alias) throw errorOf('EACCES');
      throw errorOf(found.statError || 'ENOENT');
    },
    readlinkSync(file) {
      calls.push(['readlink', file]);
      const found = entry(file);
      if (typeof found === 'string') throw errorOf('EINVAL');
      if (found.readlinkError) throw errorOf(found.readlinkError);
      return found.alias ?? found.link;
    },
    accessSync(file) {
      calls.push(['access', file]);
      const found = entry(file);
      if (found.noExec) throw errorOf('EACCES');
    },
  };
}

const ENV = { Path: `C:\\Tools;${ALIASES}` };
const win = (entries) => ({ platform: 'win32', env: ENV, isFile: defaultIsFile('win32', fakeFs(entries)) });

test('Windows: python from the Store (an alias) is found and runs as a program list', () => {
  const options = win({ [`${ALIASES}\\python.exe`]: { alias: STORE_PYTHON } });
  assert.equal(findExecutable('python', options), `${ALIASES}\\python.exe`);
  assert.deepEqual(resolveScriptProgram({ ...options, program: ['python', '-I'] }), { ok: true, argv: [`${ALIASES}\\python.exe`, '-I'], cmd: false });
  assert.deepEqual(resolveScriptProgram({ ...options, program: 'python', name: 'a.py' }).argv, [`${ALIASES}\\python.exe`], 'python when there is no py');
  assert.equal(scriptProgramsFound(options).python.found, 'python');
});

test('Windows: an alias given as an absolute path is found too', () => {
  const options = win({ [`${ALIASES}\\python3.exe`]: { alias: STORE_PYTHON } });
  assert.equal(findExecutable(`${ALIASES}\\python3.exe`, options), `${ALIASES}\\python3.exe`);
});

test('Windows: the App Installer placeholder (it only opens the Store) is not found', () => {
  const options = win({ [`${ALIASES}\\python.exe`]: { alias: PLACEHOLDER } });
  assert.equal(findExecutable('python', options), null);
  assert.equal(resolveScriptProgram({ ...options, program: ['python', '-I'] }).code, 'script_program');
  assert.equal(scriptProgramsFound(options).python.found, null);
});

test('Windows: PATH order stays: a real file before an alias, an alias before a later real file', () => {
  const real = { 'C:\\Tools\\python.exe': 'file', [`${ALIASES}\\python.exe`]: { alias: STORE_PYTHON } };
  assert.equal(findExecutable('python', win(real)), 'C:\\Tools\\python.exe');
  const later = { platform: 'win32', env: { Path: `${ALIASES};C:\\Tools` }, isFile: defaultIsFile('win32', fakeFs(real)) };
  assert.equal(findExecutable('python', later), `${ALIASES}\\python.exe`);
});

test('Windows: a folder, a dangling link and a missing file stay not found', () => {
  assert.equal(findExecutable('python', win({ [`${ALIASES}\\python.exe`]: 'dir' })), null, 'a folder');
  assert.equal(findExecutable('python', win({ [`${ALIASES}\\python.exe`]: { link: STORE_PYTHON, statError: 'ENOENT' } })), null, 'a dangling link');
  assert.equal(findExecutable('python', win({})), null, 'missing');
});

test('Windows: only an EACCES of an alias to a program below WindowsApps counts, not every EACCES', () => {
  const check = (entry) => defaultIsFile('win32', fakeFs({ 'C:\\x\\python.exe': entry }))('C:\\x\\python.exe');
  assert.equal(check({ link: STORE_PYTHON, statError: 'EACCES' }), true, 'the alias itself');
  assert.equal(check({ link: STORE_PYTHON, statError: 'EPERM' }), false, 'another error');
  assert.equal(check({ link: 'C:\\Program Files\\Other\\python.exe', statError: 'EACCES' }), false, 'a link outside WindowsApps');
  assert.equal(check({ link: `${PACKAGES}\\Example.Python\\python.dll`, statError: 'EACCES' }), false, 'a target that is no .exe');
  assert.equal(check({ link: 'WindowsApps\\Example.Python\\python3.exe', statError: 'EACCES' }), false, 'a relative target');
  assert.equal(check({ link: STORE_PYTHON, statError: 'EACCES', readlinkError: 'EACCES' }), false, 'a target that cannot be read');
  const lockedFile = fakeFs({ 'C:\\x\\python.exe': 'file' });
  lockedFile.statSync = () => { throw errorOf('EACCES'); };
  assert.equal(defaultIsFile('win32', lockedFile)('C:\\x\\python.exe'), false, 'a plain file stat cannot open (readlink: no link)');
});

test('isAppExecutionAlias: any case of the folder and the placeholder name', () => {
  const fsImpl = fakeFs({ a: { alias: STORE_PYTHON.toUpperCase() }, b: { alias: PLACEHOLDER.toLowerCase() } });
  assert.equal(isAppExecutionAlias('a', fsImpl), true);
  assert.equal(isAppExecutionAlias('b', fsImpl), false);
});

test('POSIX is unchanged: an EACCES never counts and readlink is not asked', () => {
  const fsImpl = fakeFs({ '/usr/bin/python3': { link: '/opt/WindowsApps/x/python3.exe', statError: 'EACCES' }, '/opt/bin/python3': 'file', '/opt/bin/tool': { noExec: true } });
  const check = defaultIsFile('linux', fsImpl);
  assert.equal(check('/usr/bin/python3'), false);
  assert.equal(check('/opt/bin/python3'), true);
  assert.equal(check('/opt/bin/tool'), false, 'not executable');
  assert.equal(fsImpl.calls.some(([call]) => call === 'readlink'), false);
  assert.equal(findExecutable('python3', { platform: 'linux', env: { PATH: '/usr/bin:/opt/bin' }, isFile: check }), '/opt/bin/python3');
});

// The real thing, on a Windows host whose first python in the step's PATH is
// one from the Store: found, and a stored script runs with it as [python, -I].
test('Windows: a stored script runs with a Python from the Store as [python, -I]', { skip: process.platform !== 'win32' }, async (t) => { // host-platform: an alias exists on Windows only
  const env = scriptEnv(process.env);
  const first = envPath(env).split(';').map((dir) => path.join(dir.trim().replace(/^"(.*)"$/, '$1'), 'python.exe')).find((file) => {
    try { return fs.statSync(file).isFile(); } catch (error) { return error?.code === 'EACCES'; }
  });
  if (!first || !isAppExecutionAlias(first)) return t.skip('the first python of this host is not a Store alias');
  const found = resolveScriptProgram({ program: ['python', '-I'], env });
  assert.deepEqual(found, { ok: true, argv: [first, '-I'], cmd: false });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-store-python-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'ws'));
  const dataDir = path.join(dir, 'data');
  const code = "import json, os, sys\nopen(os.environ['OAR_STEP_OUTPUTS'], 'w').write(json.dumps({'major': sys.version_info[0], 'isolated': sys.flags.isolated, 'arg': sys.argv[1]}))\n";
  const started = await startScript({
    dataDir, workspaceRoot: path.join(dir, 'ws'), runId: 'run_1', stepId: 'stp_1',
    command: [...found.argv, path.join(scriptPaths(dataDir, 'run_1', 'stp_1').scripts, 'v.py'), 'two words'],
    scripts: [{ name: 'v.py', code }], ports: [{ name: 'major', type: 'number' }, { name: 'isolated', type: 'number' }, { name: 'arg', type: 'text' }], scriptJob: null,
  });
  assert.equal(started.ok, true, started.message);
  const result = await started.done;
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(result.outputs, { major: 3, isolated: 1, arg: 'two words' });
});
