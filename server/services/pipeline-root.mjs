'use strict';

// The folder pipeline work is confined to on this relay (docs/pipelines.md,
// "Pipeline folder"): Settings → Security → Pipeline folder, kept as
// `pipelineRoot` in the relay's config.json, with COPILOT_PIPELINE_ROOT in
// the relay's environment winning over it. Unset, it is the workspace root,
// as before.
//
// resolve() is the one switch the pipeline parts read, at each step start
// (never cached): { root, kind, workspace }, where `kind` is 'pipeline' for a
// set folder and 'workspace' for the workspace root, and `workspace` is the
// workspace root either way (a session's default folder). The folder is
// checked when it is saved (absolute, an existing folder) and real-pathed
// where it is used (confineCwd), so a later re-mount still works; a value
// the environment gives is checked only where it is used.

import nodeFs from 'node:fs';
import nodePath from 'node:path';

export const PIPELINE_ROOT_CONFIG_KEY = 'pipelineRoot';
export const PIPELINE_ROOT_ENV = 'COPILOT_PIPELINE_ROOT';

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const isMap = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * The pipeline root as the parts get it: a path (the workspace root, as
 * before) or { root, kind, workspace, problem? }. Answers { root, kind,
 * workspace } and, for a set folder that breaks the path rules, `problem`.
 */
export function pipelineRootOf(value) {
  if (isMap(value)) {
    const kind = value.kind === 'pipeline' ? 'pipeline' : 'workspace';
    const root = text(value.root);
    const out = { root, kind, workspace: text(value.workspace) || (kind === 'workspace' ? root : '') };
    if (kind === 'pipeline' && text(value.problem)) out.problem = text(value.problem);
    return out;
  }
  const root = text(value);
  return { root, kind: 'workspace', workspace: root };
}

/**
 * "this relay's pipeline folder" when one is set, else "this relay's workspace
 * root". With `relay` (a text: this relay's name, for a paired relay's step)
 * "the pipeline folder of relay "<relay>"" instead.
 */
export function pipelineRootLabel(kind, relay = null) {
  if (typeof relay !== 'string') return kind === 'pipeline' ? 'this relay\'s pipeline folder' : 'this relay\'s workspace root';
  const of = text(relay) ? `relay "${text(relay)}"` : 'the relay that runs it';
  return kind === 'pipeline' ? `the pipeline folder of ${of}` : `the workspace root of ${of}`;
}

// "this relay's pipeline folder <path> cannot be used: …" and the like (confineCwd's texts), wherever they were copied.
// The path may hold any character (";" and line breaks too): the phrase after it ends it, never past the next such text.
const LOCAL_ROOT_TEXT = /this relay's (pipeline folder|workspace root)(?: ((?:(?!this relay's )[\s\S])+?) (?=cannot be used: |does not exist or cannot be read|is not an absolute path))?/g;

/**
 * `value` (a text this relay wrote, e.g. a step's error) as a paired relay
 * sees it: "this relay's pipeline folder <path> …" becomes "the pipeline
 * folder of relay "<relay>" …", with no path here.
 */
export function pairedRootText(value, relay) {
  if (typeof value !== 'string' || !value.includes('this relay\'s ')) return value;
  return value.replace(LOCAL_ROOT_TEXT, (_whole, what, place) => `${pipelineRootLabel(what === 'pipeline folder' ? 'pipeline' : 'workspace', text(relay))}${place ? ' ' : ''}`);
}

/**
 * The real path of `value` for the pipeline root checks (confineCwd, the
 * mirror), so both agree: fs.realpathSync.native where it exists, which
 * resolves a subst drive or a mapped share to its target; the JS
 * realpathSync would leave those as typed.
 */
export function pipelineRealPath(value, fsImpl = nodeFs) {
  const native = fsImpl.realpathSync?.native;
  return typeof native === 'function' ? native(value) : fsImpl.realpathSync(value);
}

/**
 * pipelineRealPath without blocking: fs.promises.realpath is the same libuv
 * realpath as realpathSync.native, so both agree. A step start awaits this one
 * (confineCwd): a share that hangs must not stop the relay.
 */
export async function pipelineRealPathAsync(value, fsImpl = nodeFs) {
  return fsImpl.promises.realpath(value);
}

/**
 * A typed folder as it is kept: trimmed, trailing separators taken off
 * except on a root (`/`, `C:\`, `\\server\share\`).
 */
export function normalizePipelineRootInput(value, { pathImpl = nodePath } = {}) {
  let out = text(value);
  if (!out) return '';
  const root = pathImpl.parse(out).root;
  while (out.length > root.length && /[\\/]$/.test(out) && (pathImpl.sep === '\\' || out.endsWith('/'))) out = out.slice(0, -1);
  return out;
}

/**
 * The path rules alone, without touching the disk ('' when the path passes):
 * absolute, and on Windows with a drive letter or a network share.
 */
export function pipelineRootShapeProblem(value, { pathImpl = nodePath } = {}) {
  const folder = text(value);
  if (!folder) return '';
  if (!pathImpl.isAbsolute(folder)) {
    return `The pipeline folder must be an absolute path (for example ${pathImpl.sep === '\\' ? 'D:\\pipelines' : '/home/dev/pipelines'}).`;
  }
  // Windows: a path rooted without a drive (\pipelines, /pipelines) would follow the relay's current drive.
  if (pathImpl.sep === '\\' && !/^[A-Za-z]:[\\/]/.test(folder) && !/^[\\/]{2}[^\\/]+[\\/]+[^\\/]+/.test(folder)) {
    return 'The pipeline folder must be a full path with a drive letter (for example D:\\pipelines) or a network share (\\\\server\\share\\pipelines).';
  }
  return '';
}

/**
 * Why `value` cannot be the pipeline folder ('' when it can): it must be an
 * absolute path of an existing folder, on Windows with a drive letter or a
 * network share. Read with stat, not real-pathed.
 */
export function pipelineRootProblem(value, { fsImpl = nodeFs, pathImpl = nodePath } = {}) {
  const folder = text(value);
  if (!folder) return '';
  const shape = pipelineRootShapeProblem(folder, { pathImpl });
  if (shape) return shape;
  let stat;
  try {
    stat = fsImpl.statSync(folder);
  } catch {
    return `The pipeline folder ${folder} does not exist or cannot be read.`;
  }
  if (!stat.isDirectory()) return `The pipeline folder ${folder} is not a folder.`;
  return '';
}

/** Read-modify-write of one key in config.json (never a dump of the in-memory config); '' or undefined drops it. */
export function writeConfigKey(configPath, key, value, { fsImpl = nodeFs, pathImpl = nodePath } = {}) {
  const target = text(configPath);
  if (!target) throw new Error('this relay has no config file to keep the setting in');
  let onDisk;
  try {
    onDisk = JSON.parse(fsImpl.readFileSync(target, 'utf8'));
  } catch (error) {
    throw new Error(`refusing to rewrite ${target}: it could not be read (${error?.message || error})`);
  }
  if (!isMap(onDisk)) throw new Error(`refusing to rewrite ${target}: it does not hold a JSON object`);
  const merged = { ...onDisk };
  if (value === undefined || value === '') delete merged[key];
  else merged[key] = value;
  const tmpPath = pathImpl.join(pathImpl.dirname(target), `.${pathImpl.basename(target)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fsImpl.writeFileSync(tmpPath, JSON.stringify(merged, null, 2), { mode: 0o600 });
    try { fsImpl.chmodSync(tmpPath, 0o600); } catch {}
    fsImpl.renameSync(tmpPath, target);
  } catch (error) {
    try { fsImpl.unlinkSync(tmpPath); } catch {}
    throw error;
  }
  return merged;
}

export class PipelineRootError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/**
 * @param {object} deps
 * @param {Function} deps.config        () => the relay's config object (read at each call, updated in place)
 * @param {string}   deps.configPath    the relay's config file
 * @param {Function} deps.workspaceRoot () => the workspace root ('' without one)
 * @param {object}   [deps.env]         the relay's environment (COPILOT_PIPELINE_ROOT)
 */
export function createPipelineRootSetting({ config = () => ({}), configPath = '', workspaceRoot = () => '', env = process.env, fsImpl = nodeFs, pathImpl = nodePath } = {}) {
  const fromEnv = () => normalizePipelineRootInput(env?.[PIPELINE_ROOT_ENV], { pathImpl });
  const fromConfig = () => normalizePipelineRootInput(config()?.[PIPELINE_ROOT_CONFIG_KEY], { pathImpl });

  /**
   * { root, kind, workspace }: read at each call, so a change applies to the
   * next step that starts. A set folder that breaks the path rules (an
   * environment value, never checked on save) also carries `problem`, and
   * confineCwd refuses every step on it.
   */
  function resolve() {
    const workspace = text(workspaceRoot());
    const folder = fromEnv() || fromConfig();
    if (!folder) return { root: workspace, kind: 'workspace', workspace };
    const problem = pipelineRootShapeProblem(folder, { pathImpl });
    return problem ? { root: folder, kind: 'pipeline', workspace, problem } : { root: folder, kind: 'pipeline', workspace };
  }

  /** What Settings shows: { value, source: 'env' | 'config' | 'unset', envName, problem, workspaceRoot }. */
  function read() {
    const env = fromEnv();
    const value = env || fromConfig();
    return {
      value,
      source: env ? 'env' : (value ? 'config' : 'unset'),
      envName: PIPELINE_ROOT_ENV,
      problem: value ? pipelineRootProblem(value, { fsImpl, pathImpl }) : '',
      workspaceRoot: text(workspaceRoot()),
    };
  }

  /** Sets (or with '' clears) the folder; refused while the environment sets it, or for a path that is not an existing absolute folder. */
  function save(input) {
    if (input !== undefined && input !== null && typeof input !== 'string') throw new PipelineRootError('invalid', 'The pipeline folder is a path (text); empty clears it.');
    if (fromEnv()) throw new PipelineRootError('env', `The pipeline folder is set by the environment (${PIPELINE_ROOT_ENV}); change it there and restart the relay.`, 409);
    const value = normalizePipelineRootInput(input || '', { pathImpl });
    const problem = pipelineRootProblem(value, { fsImpl, pathImpl });
    if (problem) throw new PipelineRootError('invalid', problem);
    writeConfigKey(configPath, PIPELINE_ROOT_CONFIG_KEY, value, { fsImpl, pathImpl });
    const live = config();
    if (live && typeof live === 'object') {
      if (value) live[PIPELINE_ROOT_CONFIG_KEY] = value;
      else delete live[PIPELINE_ROOT_CONFIG_KEY];
    }
    return read();
  }

  return { resolve, read, save };
}
