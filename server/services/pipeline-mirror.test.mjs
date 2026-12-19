// A pipeline's mirror under the pipeline root (pipeline-root.mjs): without a
// pipeline folder as before (relative to the workspace root, an absolute cwd
// as written); with one, a relative cwd is read from the folder and any cwd
// must lie inside it, links resolved.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MIRROR_WARNINGS, pairedMirrorState, resolveMirrorTarget, syncMirror } from './pipeline-mirror.mjs';
import { pipelineRealPath, pipelineRealPathAsync } from './pipeline-root.mjs';
import { confineCwd } from './pipeline-script-runner.mjs';

function place(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-mirror-root-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const ws = path.join(base, 'ws');
  const pipelines = path.join(ws, 'pipelines');
  for (const dir of [path.join(pipelines, 'repo'), path.join(ws, 'repo'), path.join(base, 'outside')]) fs.mkdirSync(dir, { recursive: true });
  return { base, ws, pipelines };
}

const model = (cwd) => ({ executor: cwd === null ? {} : { cwd }, mirror: 'pipelines/demo.pipeline.md' });
const folder = (root, workspace) => ({ root, kind: 'pipeline', workspace });

test('mirror without a pipeline folder: relative to the workspace root, an absolute cwd as written (as before)', (t) => {
  const p = place(t);
  assert.equal(resolveMirrorTarget(model('repo'), p.ws).target, path.join(p.ws, 'repo', 'pipelines', 'demo.pipeline.md'));
  assert.equal(resolveMirrorTarget(model('repo'), { root: p.ws, kind: 'workspace', workspace: p.ws }).target, path.join(p.ws, 'repo', 'pipelines', 'demo.pipeline.md'));
  assert.equal(resolveMirrorTarget(model(path.join(p.base, 'outside')), p.ws).target, path.join(p.base, 'outside', 'pipelines', 'demo.pipeline.md'));
  assert.equal(resolveMirrorTarget(model('repo'), null).warning.code, MIRROR_WARNINGS.noCwd);
});

test('mirror with a pipeline folder: written under the folder; a cwd outside it is mirror_outside; a gone folder is mirror_cwd_missing', (t) => {
  const p = place(t);
  const root = folder(p.pipelines, p.ws);
  const file = path.join(p.pipelines, 'repo', 'pipelines', 'demo.pipeline.md');
  assert.equal(resolveMirrorTarget(model('repo'), root).target, file);
  assert.equal(resolveMirrorTarget(model(path.join(p.pipelines, 'repo')), root).target, file);
  const state = syncMirror({ model: model('repo'), text: 'text\n', root, at: '2026-12-01T08:00:00.000Z', rev: 1 });
  assert.equal(state.warning, null);
  assert.equal(fs.readFileSync(file, 'utf8'), 'text\n');
  // Inside the workspace root, outside the folder: absolute, climbing, and no cwd at all is the folder itself.
  for (const cwd of [path.join(p.ws, 'repo'), '../repo', p.base]) {
    const answer = resolveMirrorTarget(model(cwd), root);
    assert.equal(answer.warning?.code, MIRROR_WARNINGS.outside, cwd);
    assert.match(answer.warning.message, /outside this relay's pipeline folder/);
  }
  assert.equal(resolveMirrorTarget(model(null), root).target, path.join(p.pipelines, 'pipelines', 'demo.pipeline.md'));
  // A set folder is enough without a workspace root.
  assert.equal(resolveMirrorTarget(model('repo'), folder(p.pipelines, '')).target, file);
  // The folder is gone.
  const gone = folder(path.join(p.base, 'gone'), p.ws);
  assert.equal(resolveMirrorTarget(model('repo'), gone).warning.code, MIRROR_WARNINGS.cwdMissing);
  const goneAbsolute = resolveMirrorTarget(model(path.join(p.ws, 'repo')), gone);
  assert.equal(goneAbsolute.warning.code, MIRROR_WARNINGS.cwdMissing);
  assert.match(goneAbsolute.warning.message, /this relay's pipeline folder .*gone does not exist or cannot be read/);
});

test('mirror with a pipeline folder: a link in the folder that points out of it is mirror_outside', (t) => {
  const p = place(t);
  try {
    fs.symlinkSync(path.join(p.ws, 'repo'), path.join(p.pipelines, 'escape'), 'junction');
  } catch (error) {
    t.skip(`this system refuses folder links (${error?.code || error})`);
    return;
  }
  const answer = resolveMirrorTarget(model('escape'), folder(p.pipelines, p.ws));
  assert.equal(answer.warning?.code, MIRROR_WARNINGS.outside);
  assert.match(answer.warning.message, /outside this relay's pipeline folder/);
});

test('mirror with a pipeline folder: a cwd or a mirror folder named ..foo inside is inside; a sibling named pipelines..foo is outside', (t) => {
  const p = place(t);
  const root = folder(p.pipelines, p.ws);
  const dotted = path.join(p.pipelines, '..foo');
  const sibling = path.join(p.ws, 'pipelines..foo');
  for (const dir of [dotted, sibling]) fs.mkdirSync(dir);
  const file = path.join(dotted, 'pipelines', 'demo.pipeline.md');
  assert.equal(resolveMirrorTarget(model(dotted), root).target, file);
  assert.equal(resolveMirrorTarget(model('..foo'), root).target, file);
  assert.equal(resolveMirrorTarget(model(sibling), root).warning?.code, MIRROR_WARNINGS.outside);
  assert.equal(resolveMirrorTarget({ executor: { cwd: 'repo' }, mirror: '..foo/demo.pipeline.md' }, root).target, path.join(p.pipelines, 'repo', '..foo', 'demo.pipeline.md'));
});

test('the mirror and confineCwd take real paths the same way (fs.realpathSync.native where it exists): a folder typed through a drive alias', async () => {
  // A fake disk: `typed` is an alias (a subst drive, a mapped share) of `real`. Only the native realpath resolves it.
  const typed = path.resolve(path.sep, 'alias', 'pipelines');
  const real = path.resolve(path.sep, 'data', 'pipelines');
  const native = (value) => {
    const rel = path.relative(typed, value);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)) ? path.join(real, rel) : path.resolve(value);
  };
  const jsRealpath = (value) => path.resolve(value);
  // fs.promises.realpath is libuv's, as realpathSync.native: on the native disk both resolve the alias.
  const disk = (realpathSync, realpath) => ({
    realpathSync,
    statSync: () => ({ isDirectory: () => true }),
    existsSync: () => true,
    lstatSync: () => { throw Object.assign(new Error('not there'), { code: 'ENOENT' }); },
    promises: { stat: async () => ({ isDirectory: () => true }), realpath: async (value) => realpath(value) },
  });
  const withNative = disk(Object.assign((value) => jsRealpath(value), { native }), native);
  assert.equal(pipelineRealPath(typed, withNative), real);
  assert.equal(pipelineRealPath(typed, disk(jsRealpath, jsRealpath)), typed, 'no .native: the JS realpath');
  // The async twin (a step start awaits it) agrees with the sync helper.
  for (const value of [typed, path.join(typed, 'repo'), real, path.resolve(path.sep, 'elsewhere')]) {
    assert.equal(await pipelineRealPathAsync(value, withNative), pipelineRealPath(value, withNative), value);
  }
  const root = folder(typed, '');
  const cwd = path.join(real, 'repo');
  assert.equal(resolveMirrorTarget(model(cwd), root, withNative).target, path.join(cwd, 'pipelines', 'demo.pipeline.md'));
  assert.equal((await confineCwd(root, cwd, { fsImpl: withNative })).dir, cwd);
  assert.equal((await confineCwd(root, path.join(typed, 'repo'), { fsImpl: withNative })).dir, cwd);
  // The JS realpath alone leaves the alias as typed, so the mirror would call the same cwd outside.
  assert.equal(resolveMirrorTarget(model(cwd), root, disk(jsRealpath, jsRealpath)).warning?.code, MIRROR_WARNINGS.outside);
});

test('pairedMirrorState: a mirror warning a paired relay reads names this relay and no path here; the stored state is left as it is', () => {
  const folder = path.resolve(path.sep, 'srv', 'pipelines');
  const cwd = path.join(folder, 'repo');
  const state = (code, message) => ({ path: 'demo.pipeline.md', sha256: null, writtenAt: null, rev: 2, warning: { code, message } });
  const cases = [
    [MIRROR_WARNINGS.cwdMissing, `this relay's pipeline folder ${folder} cannot be used: The rule.`, 'the pipeline folder of relay "relay-a" cannot be used: The rule.'],
    [MIRROR_WARNINGS.cwdMissing, `this relay's pipeline folder ${folder} does not exist or cannot be read`, 'the pipeline folder of relay "relay-a" does not exist or cannot be read'],
    [MIRROR_WARNINGS.cwdMissing, `the pipeline's cwd is not a folder on this relay: ${cwd}`, 'the pipeline\'s cwd is not a folder on relay "relay-a"'],
    [MIRROR_WARNINGS.outside, `the pipeline's cwd ${cwd} is outside this relay's pipeline folder`, 'the pipeline\'s cwd is outside the pipeline folder of relay "relay-a"'],
    [MIRROR_WARNINGS.failed, `the mirror file could not be written: EACCES: permission denied, open '${cwd}'`, 'the mirror file on relay "relay-a" could not be written'],
    [MIRROR_WARNINGS.failed, `the mirror file could not be read: EIO: i/o error, read '${cwd}'`, 'the mirror file on relay "relay-a" could not be read'],
    // Texts without a path pass as they are.
    [MIRROR_WARNINGS.outside, 'the mirror path leaves the pipeline\'s cwd', 'the mirror path leaves the pipeline\'s cwd'],
    [MIRROR_WARNINGS.changed, 'a file is already at the mirror path: import it as a new revision, or overwrite it', 'a file is already at the mirror path: import it as a new revision, or overwrite it'],
    // A code it does not know shows no text of its own.
    ['mirror_new', `something at ${cwd}`, 'the mirror on relay "relay-a" has a problem (mirror_new)'],
  ];
  for (const [code, local, paired] of cases) {
    const stored = state(code, local);
    const shown = pairedMirrorState(stored, 'relay-a');
    assert.deepEqual(shown, { ...stored, warning: { code, message: paired } });
    assert.ok(!JSON.stringify(shown).includes(folder), paired);
    assert.equal(stored.warning.message, local, 'the stored state is not changed');
  }
  assert.equal(pairedMirrorState(null, 'relay-a'), null);
  const clean = state(MIRROR_WARNINGS.changed, '');
  clean.warning = null;
  assert.equal(pairedMirrorState(clean, 'relay-a'), clean);
});
