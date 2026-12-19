// The pipeline folder (pipeline-root.mjs) and the one cwd check that reads it
// (confineCwd): with and without the setting, the saved value's rules, the
// environment override, links out of the folder, and the Windows path cases
// as pure unit tests on path.win32 with a fake realpath.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import {
  PIPELINE_ROOT_CONFIG_KEY,
  PIPELINE_ROOT_ENV,
  createPipelineRootSetting,
  normalizePipelineRootInput,
  pairedRootText,
  pipelineRootOf,
  pipelineRootProblem,
} from './pipeline-root.mjs';
import { confineCwd, isInside, startScript } from './pipeline-script-runner.mjs';
import { resolveMirrorTarget } from './pipeline-mirror.mjs';

const NODE = process.execPath;

// A workspace root holding a pipeline folder (with a job folder) and a
// folder beside it, a folder outside both, a data folder and a config file.
function place(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pipeline-root-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const ws = path.join(base, 'ws');
  const pipelines = path.join(ws, 'pipelines');
  const job = path.join(pipelines, 'job');
  const beside = path.join(ws, 'beside');
  const outside = path.join(base, 'outside');
  const data = path.join(base, 'data');
  for (const dir of [job, beside, outside, data]) fs.mkdirSync(dir, { recursive: true });
  const configPath = path.join(base, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ port: 3333, cliBinaries: { claude: '/opt/claude' } }, null, 2));
  return { base, ws, pipelines, job, beside, outside, data, configPath };
}

const setFolder = (root, workspace = '') => ({ root, kind: 'pipeline', workspace });

async function refused(root, cwd, pattern, options) {
  const answer = await confineCwd(root, cwd, options);
  assert.equal(answer.ok, false, `${cwd} should be refused`);
  assert.equal(answer.code, 'cwd_refused');
  assert.match(answer.message, pattern);
}

test('pipelineRootOf: a bare path is the workspace root; a set folder keeps its kind and the workspace root', () => {
  assert.deepEqual(pipelineRootOf('/home/dev/ws'), { root: '/home/dev/ws', kind: 'workspace', workspace: '/home/dev/ws' });
  assert.deepEqual(pipelineRootOf(''), { root: '', kind: 'workspace', workspace: '' });
  assert.deepEqual(pipelineRootOf(null), { root: '', kind: 'workspace', workspace: '' });
  assert.deepEqual(pipelineRootOf(setFolder('/home/dev/pipelines', '/home/dev/ws')), { root: '/home/dev/pipelines', kind: 'pipeline', workspace: '/home/dev/ws' });
  assert.deepEqual(pipelineRootOf({ root: '/w', kind: 'other' }), { root: '/w', kind: 'workspace', workspace: '/w' });
});

test('normalizePipelineRootInput: trims, strips trailing separators but keeps a root', () => {
  const posix = { pathImpl: path.posix };
  const win = { pathImpl: path.win32 };
  assert.equal(normalizePipelineRootInput('  /home/dev/pipelines//  ', posix), '/home/dev/pipelines');
  assert.equal(normalizePipelineRootInput('/', posix), '/');
  assert.equal(normalizePipelineRootInput('/home/dev/a\\', posix), '/home/dev/a\\', 'a backslash is a name character on POSIX');
  assert.equal(normalizePipelineRootInput('D:\\pipelines\\', win), 'D:\\pipelines');
  assert.equal(normalizePipelineRootInput('D:\\pipelines/\\', win), 'D:\\pipelines');
  assert.equal(normalizePipelineRootInput('C:\\', win), 'C:\\');
  assert.equal(normalizePipelineRootInput('\\\\server\\share\\', win), '\\\\server\\share\\');
  assert.equal(normalizePipelineRootInput('\\\\server\\share\\pipelines\\', win), '\\\\server\\share\\pipelines');
  assert.equal(normalizePipelineRootInput('', win), '');
  assert.equal(normalizePipelineRootInput(undefined, win), '');
});

test('pipelineRootProblem: an absolute path of an existing folder; relative, a file or a missing path is refused', (t) => {
  const p = place(t);
  assert.equal(pipelineRootProblem(p.pipelines), '');
  assert.equal(pipelineRootProblem(''), '');
  assert.match(pipelineRootProblem('pipelines'), /must be an absolute path/);
  assert.match(pipelineRootProblem('D:pipelines', { pathImpl: path.win32, fsImpl: fs }), /must be an absolute path/);
  assert.match(pipelineRootProblem(path.join(p.base, 'missing')), /does not exist or cannot be read/);
  fs.writeFileSync(path.join(p.base, 'file.txt'), 'x');
  assert.match(pipelineRootProblem(path.join(p.base, 'file.txt')), /is not a folder/);
});

test('pipelineRootProblem on Windows (path.win32): a drive letter or a network share is needed; rooted paths without a drive are refused', () => {
  const win = { pathImpl: path.win32, fsImpl: { statSync: () => ({ isDirectory: () => true }) } };
  for (const rooted of ['\\wt', '/wt', '\\wt\\pipelines']) {
    assert.match(pipelineRootProblem(rooted, win), /full path with a drive letter \(for example D:\\pipelines\) or a network share/, rooted);
  }
  assert.equal(pipelineRootProblem('D:\\pipelines', win), '');
  assert.equal(pipelineRootProblem('d:/pipelines', win), '');
  assert.equal(pipelineRootProblem('\\\\server\\share\\pipelines', win), '');
  assert.equal(pipelineRootProblem('//server/share/pipelines', win), '');
  // POSIX stays as it was: a rooted path is absolute.
  assert.equal(pipelineRootProblem('/home/dev/pipelines', { pathImpl: path.posix, fsImpl: win.fsImpl }), '');
});

test('the setting: unset is the workspace root; a saved folder is read at each call, kept in config.json, and cleared again', (t) => {
  const p = place(t);
  const config = JSON.parse(fs.readFileSync(p.configPath, 'utf8'));
  let workspace = p.ws;
  const setting = createPipelineRootSetting({ config: () => config, configPath: p.configPath, workspaceRoot: () => workspace, env: {} });
  assert.deepEqual(setting.resolve(), { root: p.ws, kind: 'workspace', workspace: p.ws });
  assert.equal(setting.read().source, 'unset');
  const saved = setting.save(`  ${p.pipelines}${path.sep}  `);
  assert.equal(saved.value, p.pipelines);
  assert.equal(saved.source, 'config');
  assert.equal(saved.problem, '');
  assert.deepEqual(setting.resolve(), { root: p.pipelines, kind: 'pipeline', workspace: p.ws });
  const onDisk = JSON.parse(fs.readFileSync(p.configPath, 'utf8'));
  assert.equal(onDisk[PIPELINE_ROOT_CONFIG_KEY], p.pipelines);
  assert.deepEqual(onDisk.cliBinaries, { claude: '/opt/claude' }, 'the other keys stay');
  // The workspace root moving changes the session default, not the folder.
  workspace = p.beside;
  assert.deepEqual(setting.resolve(), { root: p.pipelines, kind: 'pipeline', workspace: p.beside });
  // Refused saves change nothing.
  for (const bad of ['relative/dir', path.join(p.base, 'missing'), 42]) {
    assert.throws(() => setting.save(bad), (error) => error.code === 'invalid' && error.status === 400);
  }
  assert.equal(JSON.parse(fs.readFileSync(p.configPath, 'utf8'))[PIPELINE_ROOT_CONFIG_KEY], p.pipelines);
  // Empty clears it: the key leaves config.json and the workspace root is the root again.
  assert.equal(setting.save('').source, 'unset');
  assert.equal(PIPELINE_ROOT_CONFIG_KEY in JSON.parse(fs.readFileSync(p.configPath, 'utf8')), false);
  assert.equal(PIPELINE_ROOT_CONFIG_KEY in config, false);
  assert.deepEqual(setting.resolve(), { root: p.beside, kind: 'workspace', workspace: p.beside });
});

test('the setting: COPILOT_PIPELINE_ROOT wins over the config key, refuses saves, and a bad value is shown, not fatal', (t) => {
  const p = place(t);
  const config = { [PIPELINE_ROOT_CONFIG_KEY]: p.beside };
  const env = { [PIPELINE_ROOT_ENV]: `${p.pipelines}${path.sep}` };
  const setting = createPipelineRootSetting({ config: () => config, configPath: p.configPath, workspaceRoot: () => p.ws, env });
  assert.deepEqual(setting.resolve(), { root: p.pipelines, kind: 'pipeline', workspace: p.ws });
  assert.deepEqual({ ...setting.read(), workspaceRoot: undefined }, { value: p.pipelines, source: 'env', envName: PIPELINE_ROOT_ENV, problem: '', workspaceRoot: undefined });
  assert.throws(() => setting.save(''), (error) => error.code === 'env' && error.status === 409);
  assert.throws(() => setting.save(p.job), (error) => error.code === 'env');
  assert.equal(config[PIPELINE_ROOT_CONFIG_KEY], p.beside);
  env[PIPELINE_ROOT_ENV] = path.join(p.base, 'gone');
  assert.match(setting.read().problem, /does not exist/);
  assert.equal(setting.resolve().kind, 'pipeline', 'no fallback to the workspace root');
});

test('confineCwd without the setting: the workspace root, with the old texts', async (t) => {
  const p = place(t);
  assert.equal((await confineCwd(p.ws, 'beside')).dir, p.beside);
  assert.equal((await confineCwd({ root: p.ws, kind: 'workspace' }, 'beside')).dir, p.beside);
  await refused(p.ws, p.outside, /outside this relay's workspace root/);
  await refused('', 'x', /this relay has no workspace root, so it runs no scripts/);
  await refused(path.join(p.base, 'no-root'), 'x', /^the workspace root of this relay cannot be read$/);
});

test('confineCwd with the setting: relative cwds read from the folder; the rest of the workspace root is outside', async (t) => {
  const p = place(t);
  const root = setFolder(p.pipelines, p.ws);
  assert.deepEqual(await confineCwd(root, 'job'), { ok: true, dir: p.job, root: p.pipelines });
  assert.equal((await confineCwd(root, '')).dir, p.pipelines);
  assert.equal((await confineCwd(root, p.job)).dir, p.job, 'an absolute cwd inside the folder');
  // Inside the workspace root, but outside the folder: refused, naming the folder.
  await refused(root, p.beside, /the working directory .* is outside this relay's pipeline folder/);
  await refused(root, '../beside', /outside this relay's pipeline folder/);
  await refused(root, p.ws, /outside this relay's pipeline folder/);
  await refused(root, p.outside, /outside this relay's pipeline folder/);
  await refused(root, 'missing', /does not exist on this relay/);
});

test('confineCwd with the setting: a set folder is enough without a workspace root', async (t) => {
  const p = place(t);
  assert.equal((await confineCwd(setFolder(p.pipelines, ''), 'job')).dir, p.job);
});

test('confineCwd: a set folder that is gone, a file or relative refuses with cwd_refused, never the workspace root', async (t) => {
  const p = place(t);
  const gone = path.join(p.base, 'gone');
  fs.mkdirSync(gone);
  const root = setFolder(gone, p.ws);
  assert.equal((await confineCwd(root, '')).ok, true);
  fs.rmSync(gone, { recursive: true });
  await refused(root, '', new RegExp(`this relay's pipeline folder .*gone does not exist or cannot be read`));
  await refused(root, p.beside, /pipeline folder .* does not exist or cannot be read/);
  fs.writeFileSync(path.join(p.base, 'file.txt'), 'x');
  await refused(setFolder(path.join(p.base, 'file.txt'), p.ws), '', /does not exist or cannot be read/);
  await refused(setFolder('relative/pipelines', p.ws), '', /this relay's pipeline folder relative\/pipelines is not an absolute path/);
});

test('confineCwd for a paired relay\'s step (asRelay): the texts name this relay and no path here; this relay\'s own steps name the folder', async (t) => {
  const p = place(t);
  const gone = setFolder(path.join(p.base, 'gone'), p.ws);
  const local = await confineCwd(gone, '');
  assert.equal(local.message, `this relay's pipeline folder ${path.join(p.base, 'gone')} does not exist or cannot be read`);
  const paired = { asRelay: 'relay-a' };
  const texts = [
    [gone, '', 'the pipeline folder of relay "relay-a" does not exist or cannot be read'],
    [setFolder('relative/pipelines', p.ws), '', 'the pipeline folder of relay "relay-a" is not an absolute path'],
    [setFolder(p.pipelines, p.ws), '../beside', 'the working directory ../beside is outside the pipeline folder of relay "relay-a"'],
    [p.ws, '../outside', 'the working directory ../outside is outside the workspace root of relay "relay-a"'],
  ];
  for (const [root, cwd, message] of texts) {
    const answer = await confineCwd(root, cwd, paired);
    assert.deepEqual([answer.code, answer.message], ['cwd_refused', message]);
    assert.equal(answer.message.includes(p.base), false);
  }
  // A relay without a name: the relay that runs it.
  assert.equal((await confineCwd(gone, '', { asRelay: '' })).message, 'the pipeline folder of the relay that runs it does not exist or cannot be read');
  // Its own steps are as before.
  assert.equal((await confineCwd(setFolder(p.pipelines, p.ws), 'job', paired)).dir, p.job);
});

test('confineCwd with the setting: a link inside the folder that points out of it is refused; one that stays inside is followed', async (t) => {
  const p = place(t);
  const root = setFolder(p.pipelines, p.ws);
  try {
    fs.symlinkSync(p.beside, path.join(p.pipelines, 'escape'), 'junction');
    fs.symlinkSync(p.job, path.join(p.pipelines, 'alias'), 'junction');
  } catch (error) {
    t.skip(`this system refuses folder links (${error?.code || error})`);
    return;
  }
  await refused(root, 'escape', /outside this relay's pipeline folder/);
  assert.equal((await confineCwd(root, 'alias')).dir, p.job);
  // The folder itself reached through a link: both sides are real paths.
  fs.symlinkSync(p.pipelines, path.join(p.base, 'via-link'), 'junction');
  assert.equal((await confineCwd(setFolder(path.join(p.base, 'via-link'), p.ws), 'job')).dir, p.job);
});

test('isInside: a child named ..foo is inside; .. and ../x are not (POSIX and Windows)', () => {
  assert.equal(isInside('/home/dev/pipelines', '/home/dev/pipelines/..foo', path.posix), true);
  assert.equal(isInside('/home/dev/pipelines', '/home/dev/pipelines/..', path.posix), false);
  assert.equal(isInside('/home/dev/pipelines', '/home/dev', path.posix), false);
  assert.equal(isInside('/home/dev/pipelines', '/home/dev/other', path.posix), false);
  assert.equal(isInside('D:\\pipelines', 'D:\\pipelines\\..foo', path.win32), true);
  assert.equal(isInside('D:\\pipelines', 'D:\\other', path.win32), false);
});

// path.win32 with a fake realpath: `links` maps a path (any case) to its real form; the rest resolve as typed.
// Every path is a folder here.
function winFs(links = {}) {
  const real = (value) => {
    const resolved = path.win32.resolve(value);
    for (const [from, to] of Object.entries(links)) {
      const rel = path.win32.relative(from, resolved);
      if (rel === '' || (!rel.startsWith('..') && !path.win32.isAbsolute(rel))) return path.win32.join(to, rel);
    }
    return resolved;
  };
  const realpathSync = (value) => real(value);
  realpathSync.native = realpathSync;
  return {
    realpathSync,
    promises: {
      stat: async () => ({ isDirectory: () => true }),
      realpath: async (value) => real(value),
    },
  };
}

test('Windows paths (path.win32, fake realpath): case, trailing separators, prefixes, other drives, UNC and mapped drives', async () => {
  const options = { pathImpl: path.win32, fsImpl: winFs() };
  const inside = async (root, cwd, dir) => {
    const answer = await confineCwd(setFolder(root), cwd, options);
    assert.equal(answer.ok, true, `${cwd} under ${root}: ${answer.message}`);
    assert.equal(answer.dir.toLowerCase(), dir.toLowerCase());
  };
  const outside = (root, cwd, opts = options) => refused(setFolder(root), cwd, /outside this relay's pipeline folder/, opts);
  await inside('D:\\pipelines', 'd:\\Pipelines\\job', 'd:\\Pipelines\\job');
  await inside('D:\\pipelines\\', 'D:\\pipelines\\job', 'D:\\pipelines\\job');
  await inside('D:\\pipelines', 'job\\step', 'D:\\pipelines\\job\\step');
  await inside('D:\\pipelines', 'D:\\pipelines\\..foo', 'D:\\pipelines\\..foo');
  await outside('D:\\pipelines', 'D:\\pipelines2\\x');
  await outside('D:\\pipelines', 'C:\\x');
  await outside('D:\\pipelines', '..\\x');
  await inside('\\\\server\\share\\pipelines', '\\\\server\\share\\pipelines\\job', '\\\\server\\share\\pipelines\\job');
  await outside('\\\\server\\share\\pipelines', '\\\\server\\other');
  await outside('\\\\server\\share\\pipelines', '\\\\server\\share\\other\\job');
  // A mapped drive whose real path is a UNC path: the real forms decide.
  const mapped = { pathImpl: path.win32, fsImpl: winFs({ 'P:\\': '\\\\server\\share\\' }) };
  assert.equal((await confineCwd(setFolder('\\\\server\\share\\pipelines'), 'P:\\pipelines\\job', mapped)).ok, true);
  assert.equal((await confineCwd(setFolder('P:\\pipelines'), '\\\\server\\share\\pipelines\\job', mapped)).ok, true);
  await outside('P:\\pipelines', '\\\\server\\share\\elsewhere', mapped);
  // A junction inside the folder whose real path is on another drive.
  const junction = { pathImpl: path.win32, fsImpl: winFs({ 'D:\\pipelines\\escape': 'E:\\data' }) };
  await outside('D:\\pipelines', 'escape', junction);
  // Without the setting, the old text.
  await refused('D:\\ws', 'C:\\x', /outside this relay's workspace root/, options);
});

test('COPILOT_PIPELINE_ROOT=\\pipelines on Windows (path.win32): the relay starts, but every step is refused, with no fallback to the current drive', async () => {
  const env = { [PIPELINE_ROOT_ENV]: '\\pipelines' };
  const setting = createPipelineRootSetting({ config: () => ({}), workspaceRoot: () => 'D:\\ws', env, pathImpl: path.win32, fsImpl: { statSync: () => ({ isDirectory: () => true }) } });
  const resolved = setting.resolve();
  assert.deepEqual([resolved.root, resolved.kind, resolved.workspace], ['\\pipelines', 'pipeline', 'D:\\ws']);
  assert.match(resolved.problem, /full path with a drive letter/);
  assert.match(setting.read().problem, /full path with a drive letter/, 'Settings shows it');
  // The fake disk has every folder, so only the rule stops \pipelines from reading as <current drive>:\pipelines.
  const options = { pathImpl: path.win32, fsImpl: winFs() };
  for (const cwd of ['', 'job', 'D:\\ws\\job']) {
    await refused(resolved, cwd, /^this relay's pipeline folder \\pipelines cannot be used: The pipeline folder must be a full path with a drive letter \(for example D:\\pipelines\) or a network share/, options);
  }
  // For a paired relay's step: the relay's name and the rule, not the folder.
  env[PIPELINE_ROOT_ENV] = '\\team\\pipes';
  const pairedAnswer = await confineCwd(setting.resolve(), 'job', { ...options, asRelay: 'relay-a' });
  assert.equal(pairedAnswer.message, `the pipeline folder of relay "relay-a" cannot be used: ${setting.resolve().problem}`);
  assert.equal(pairedAnswer.message.includes('\\team\\pipes'), false);
  assert.match((await confineCwd(setting.resolve(), 'job', options)).message, /^this relay's pipeline folder \\team\\pipes cannot be used: /);
  // The mirror does not write there either.
  const mirror = resolveMirrorTarget({ mirror: 'job.pipeline.md', executor: { cwd: 'job' } }, resolved);
  assert.equal(mirror.warning?.code, 'mirror_cwd_missing');
  assert.match(mirror.warning.message, /this relay's pipeline folder \\pipelines cannot be used/);
  // A drive letter or a share in the environment carries no problem.
  env[PIPELINE_ROOT_ENV] = 'D:\\pipelines';
  assert.equal(setting.resolve().problem, undefined);
  assert.equal((await confineCwd(setting.resolve(), 'job', options)).ok, true);
});

test('a script called by an absolute path outside the folder still runs; only its cwd is confined', async (t) => {
  const p = place(t);
  const script = path.join(p.outside, 'tool.js');
  fs.writeFileSync(script, `require('node:fs').writeFileSync(process.env.OAR_STEP_OUTPUTS, JSON.stringify({ cwd: process.cwd() }));`);
  const root = setFolder(p.pipelines, p.ws);
  const started = await startScript({ dataDir: p.data, workspaceRoot: root, runId: 'run_1', stepId: 'stp_1', cwd: 'job', command: [NODE, script] });
  assert.equal(started.ok, true, started.message);
  const result = await started.done;
  assert.equal(result.ok, true, result.message);
  assert.equal(fs.realpathSync(result.outputs.cwd), p.job);
  // The same script with a cwd outside the folder (inside the workspace root) does not start.
  const refusedStart = await startScript({ dataDir: p.data, workspaceRoot: root, runId: 'run_1', stepId: 'stp_2', cwd: p.beside, command: [NODE, script] });
  assert.equal(refusedStart.code, 'cwd_refused');
  assert.match(refusedStart.message, /outside this relay's pipeline folder/);
});

test('pairedRootText: a text this relay wrote about its pipeline root names the relay and no path, wherever it was copied', () => {
  const folder = path.resolve(path.sep, 'srv', 'pipelines');
  const cases = [
    [`this relay's pipeline folder ${folder} does not exist or cannot be read`, 'the pipeline folder of relay "relay-a" does not exist or cannot be read'],
    [`this relay's pipeline folder ${folder} is not an absolute path`, 'the pipeline folder of relay "relay-a" is not an absolute path'],
    [`this relay's workspace root ${folder} cannot be used: The rule.`, 'the workspace root of relay "relay-a" cannot be used: The rule.'],
    // As the executors copy it, with their own tail.
    [`this relay's pipeline folder ${folder} does not exist or cannot be read; nothing was created`, 'the pipeline folder of relay "relay-a" does not exist or cannot be read; nothing was created'],
    // No path to take out: only the name changes.
    ['the working directory ../beside is outside this relay\'s pipeline folder', 'the working directory ../beside is outside the pipeline folder of relay "relay-a"'],
  ];
  for (const [local, paired] of cases) {
    assert.equal(pairedRootText(local, 'relay-a'), paired);
    assert.ok(!pairedRootText(local, 'relay-a').includes(folder));
  }
  // ";" and line breaks are legal in folder names on both systems: the whole path goes, the tail after the phrase stays.
  for (const odd of [path.resolve(path.sep, 'srv', 'a;b', 'pipes'), path.win32.resolve('D:\\data;old\\pipes'), path.resolve(path.sep, 'srv', 'a\nb', 'pipes')]) {
    const local = `this relay's pipeline folder ${odd} does not exist or cannot be read; nothing was created`;
    assert.equal(pairedRootText(local, 'relay-a'), 'the pipeline folder of relay "relay-a" does not exist or cannot be read; nothing was created');
    const unusable = `this relay's pipeline folder ${odd} cannot be used: The rule.`;
    assert.equal(pairedRootText(unusable, 'relay-a'), 'the pipeline folder of relay "relay-a" cannot be used: The rule.');
    assert.ok(local.includes(odd), 'the local text keeps the path');
  }
  // Two such texts joined: each loses its own path, the text between them stays.
  assert.equal(
    pairedRootText(`step a: this relay's pipeline folder ${folder} is not an absolute path; step b: this relay's workspace root ${folder} does not exist or cannot be read`, 'relay-a'),
    'step a: the pipeline folder of relay "relay-a" is not an absolute path; step b: the workspace root of relay "relay-a" does not exist or cannot be read',
  );
  // Other texts and values pass as they are.
  assert.equal(pairedRootText('the step failed', 'relay-a'), 'the step failed');
  assert.equal(pairedRootText(7, 'relay-a'), 7);
});
