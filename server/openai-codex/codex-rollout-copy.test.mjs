import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CODEX_PLAN_PROVIDER_ID, OPENAI_CODEX_PROVIDER_ID } from '../../shared/openai-codex.mjs';
import { codexHomeFor, codexPlanHome } from './codex-paths.mjs';
import {
  CODEX_ROLLOUT_CODES,
  CodexRolloutError,
  codexBillingHome,
  codexThreadIdForPath,
  copyCodexRollout,
  findCodexRollout,
} from './codex-rollout-copy.mjs';

// The rollout copy of a Codex chat's billing switch, on real folders: one
// file, the thread's rollout, between the two known homes and nothing else.

const CONV = 'conv-1';
const THREAD = '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0001';
const DATED = ['sessions', '2026', '10', '25'];
const ROLLOUT_NAME = `rollout-2026-10-25T12-00-00-${THREAD}.jsonl`;
const BODY = '{"type":"session_meta"}\n{"type":"turn","text":"invented rollout line"}\n';
const posixOnly = { skip: process.platform === 'win32' ? 'POSIX modes and links' : false };

const dirs = [];
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function dataDir() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-codex-rollout-')));
  dirs.push(dir);
  return dir;
}

function homeOf(data, mode) {
  return mode === CODEX_PLAN_PROVIDER_ID ? codexPlanHome(data) : codexHomeFor(data, CONV);
}

function writeRollout(data, mode, { name = ROLLOUT_NAME, dated = DATED, body = BODY } = {}) {
  const folder = path.join(homeOf(data, mode), ...dated);
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, name);
  fs.writeFileSync(file, body);
  return file;
}

// Every file under a folder, as paths relative to it.
function filesUnder(root) {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else found.push(path.relative(root, full).split(path.sep).join('/'));
    }
  };
  if (fs.existsSync(root)) walk(root);
  return found.sort();
}

// The copy as the tests call it: the platform's own modes, no icacls run.
function copy(data, args = {}) {
  return copyCodexRollout({
    dataDir: data,
    conversationId: CONV,
    threadId: THREAD,
    from: OPENAI_CODEX_PROVIDER_ID,
    to: CODEX_PLAN_PROVIDER_ID,
    env: { USERNAME: 'dev' },
    runAcl: () => {},
    ...args,
  });
}

function refusalOf(run) {
  try {
    run();
  } catch (error) {
    return error;
  }
  return null;
}

test('the two homes are the chat\'s own and the plan\'s; another mode is refused', () => {
  const data = path.resolve('/data');
  assert.equal(codexBillingHome(data, CONV, OPENAI_CODEX_PROVIDER_ID), codexHomeFor(data, CONV));
  assert.equal(codexBillingHome(data, CONV, CODEX_PLAN_PROVIDER_ID), codexPlanHome(data));
  for (const mode of ['claude', '', '../plan', undefined]) {
    assert.equal(refusalOf(() => codexBillingHome(data, CONV, mode))?.code, CODEX_ROLLOUT_CODES.badMode);
  }
});

test('key → plan and plan → key: the one rollout file arrives at the same place, byte for byte', () => {
  for (const [from, to] of [[OPENAI_CODEX_PROVIDER_ID, CODEX_PLAN_PROVIDER_ID], [CODEX_PLAN_PROVIDER_ID, OPENAI_CODEX_PROVIDER_ID]]) {
    const data = dataDir();
    const source = writeRollout(data, from);
    const result = copy(data, { from, to });
    assert.equal(result.copied, true);
    assert.deepEqual(filesUnder(homeOf(data, to)), [[...DATED, ROLLOUT_NAME].join('/')], `${from} → ${to}`);
    assert.equal(fs.readFileSync(path.join(homeOf(data, to), ...DATED, ROLLOUT_NAME), 'utf8'), BODY);
    // The source stays as it was.
    assert.equal(fs.readFileSync(source, 'utf8'), BODY);
  }
});

test('nothing but the rollout is copied: not auth.json, not config.toml, not another thread, not a folder', () => {
  const data = dataDir();
  const plan = homeOf(data, CODEX_PLAN_PROVIDER_ID);
  writeRollout(data, CODEX_PLAN_PROVIDER_ID);
  writeRollout(data, CODEX_PLAN_PROVIDER_ID, { name: 'rollout-2026-10-25T12-05-00-0199aaaa-bbbb-7ccc-8ddd-eeeeffff0002.jsonl' });
  fs.writeFileSync(path.join(plan, 'auth.json'), '{"tokens":{"access_token":"fake-plan-token"}}');
  fs.writeFileSync(path.join(plan, 'config.toml'), 'model = "invented"\n');
  fs.mkdirSync(path.join(plan, 'log'), { recursive: true });
  fs.writeFileSync(path.join(plan, 'log', 'codex.log'), 'line\n');
  copy(data, { from: CODEX_PLAN_PROVIDER_ID, to: OPENAI_CODEX_PROVIDER_ID });
  const key = homeOf(data, OPENAI_CODEX_PROVIDER_ID);
  assert.deepEqual(filesUnder(key), [[...DATED, ROLLOUT_NAME].join('/')]);
  assert.equal(fs.existsSync(path.join(key, 'auth.json')), false);
  assert.equal(fs.existsSync(path.join(key, 'config.toml')), false);
});

test('a hostile thread id is refused before any path is built', () => {
  const data = dataDir();
  writeRollout(data, OPENAI_CODEX_PROVIDER_ID);
  const reads = [];
  const fsImpl = new Proxy(fs, {
    get(target, name) {
      const value = target[name];
      if (typeof value !== 'function') return value;
      return (...args) => {
        reads.push(String(name));
        return value.apply(target, args);
      };
    },
  });
  const hostile = [
    '..',
    '../auth',
    '..\\auth',
    `../../plan/sessions/2026/10/25/${THREAD}`,
    `C:${THREAD}`,
    `C:\\data\\${THREAD}`,
    `/data/${THREAD}`,
    `a/${THREAD}`,
    `a\\${THREAD}`,
    'auth.json',
    `${THREAD}.jsonl`,
    `${THREAD}\u0000`,
    ` ${THREAD}`,
    '*',
    '',
    '-leading-dash',
    'x'.repeat(129),
    null,
    undefined,
    42,
    { toString: () => THREAD },
  ];
  for (const threadId of hostile) {
    assert.equal(codexThreadIdForPath(threadId), '', String(threadId));
    const error = refusalOf(() => copy(data, { threadId, fsImpl }));
    assert.ok(error instanceof CodexRolloutError, String(threadId));
    assert.equal(error.code, CODEX_ROLLOUT_CODES.badThread, String(threadId));
    assert.equal(refusalOf(() => findCodexRollout(homeOf(data, OPENAI_CODEX_PROVIDER_ID), threadId))?.code, CODEX_ROLLOUT_CODES.badThread);
  }
  assert.deepEqual(reads, [], 'no file system call for a refused id');
  assert.equal(fs.existsSync(homeOf(data, CODEX_PLAN_PROVIDER_ID)), false);
  assert.equal(codexThreadIdForPath(THREAD), THREAD);
});

test('a hostile conversation id is refused: no home outside the homes folder', () => {
  const data = dataDir();
  for (const conversationId of ['..', '../plan', 'a/b', 'a\\b', 'C:', '']) {
    const error = refusalOf(() => copy(data, { conversationId }));
    assert.ok(error instanceof CodexRolloutError, conversationId);
    assert.equal(error.code, CODEX_ROLLOUT_CODES.failed, conversationId);
  }
  assert.deepEqual(fs.readdirSync(data), []);
});

test('no rollout: refused as missing; a rollout outside sessions/ or under another name does not count', () => {
  const data = dataDir();
  const key = homeOf(data, OPENAI_CODEX_PROVIDER_ID);
  fs.mkdirSync(key, { recursive: true });
  assert.equal(refusalOf(() => copy(data))?.code, CODEX_ROLLOUT_CODES.missing);
  // In the home itself, not under sessions/.
  fs.writeFileSync(path.join(key, ROLLOUT_NAME), BODY);
  // Under sessions/, but the name only contains the id.
  writeRollout(data, OPENAI_CODEX_PROVIDER_ID, { name: `rollout-${THREAD}.jsonl.bak` });
  writeRollout(data, OPENAI_CODEX_PROVIDER_ID, { name: `${THREAD}.jsonl` });
  // A folder under the thread's name.
  fs.mkdirSync(path.join(key, ...DATED, `folder-${THREAD}.jsonl`), { recursive: true });
  assert.equal(findCodexRollout(key, THREAD), null);
  assert.equal(refusalOf(() => copy(data))?.code, CODEX_ROLLOUT_CODES.missing);
  assert.equal(fs.existsSync(homeOf(data, CODEX_PLAN_PROVIDER_ID)), false);
});

test('more than one rollout of the thread: refused, none picked, nothing written', () => {
  const data = dataDir();
  writeRollout(data, OPENAI_CODEX_PROVIDER_ID);
  writeRollout(data, OPENAI_CODEX_PROVIDER_ID, { dated: ['sessions', '2026', '10', '26'], name: `rollout-2026-10-26T08-00-00-${THREAD}.jsonl` });
  assert.equal(refusalOf(() => copy(data))?.code, CODEX_ROLLOUT_CODES.ambiguous);
  assert.deepEqual(filesUnder(homeOf(data, CODEX_PLAN_PROVIDER_ID)), []);
});

test('a link is never followed: the rollout, a dated folder, sessions/ or the home as a link refuses', posixOnly, () => {
  const outside = (data) => {
    const dir = path.join(data, 'elsewhere');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, ROLLOUT_NAME), 'outside body\n');
    return dir;
  };
  // The rollout itself is a link to a file outside the home.
  {
    const data = dataDir();
    const folder = path.join(homeOf(data, OPENAI_CODEX_PROVIDER_ID), ...DATED);
    fs.mkdirSync(folder, { recursive: true });
    fs.symlinkSync(path.join(outside(data), ROLLOUT_NAME), path.join(folder, ROLLOUT_NAME));
    assert.equal(refusalOf(() => copy(data))?.code, CODEX_ROLLOUT_CODES.outside);
  }
  // A dated folder is a link: not walked, so the thread has no rollout.
  {
    const data = dataDir();
    const sessions = path.join(homeOf(data, OPENAI_CODEX_PROVIDER_ID), 'sessions');
    fs.mkdirSync(sessions, { recursive: true });
    fs.symlinkSync(outside(data), path.join(sessions, '2026'), 'dir');
    assert.equal(refusalOf(() => copy(data))?.code, CODEX_ROLLOUT_CODES.missing);
  }
  // sessions/ is a link.
  {
    const data = dataDir();
    const home = homeOf(data, OPENAI_CODEX_PROVIDER_ID);
    fs.mkdirSync(home, { recursive: true });
    fs.symlinkSync(outside(data), path.join(home, 'sessions'), 'dir');
    assert.equal(refusalOf(() => copy(data))?.code, CODEX_ROLLOUT_CODES.outside);
  }
  // The source home is a link.
  {
    const data = dataDir();
    const real = path.join(data, 'real-home');
    fs.mkdirSync(path.join(real, ...DATED), { recursive: true });
    fs.writeFileSync(path.join(real, ...DATED, ROLLOUT_NAME), BODY);
    fs.mkdirSync(path.dirname(homeOf(data, OPENAI_CODEX_PROVIDER_ID)), { recursive: true });
    fs.symlinkSync(real, homeOf(data, OPENAI_CODEX_PROVIDER_ID), 'dir');
    assert.equal(refusalOf(() => copy(data))?.code, CODEX_ROLLOUT_CODES.outside);
  }
  // The target's sessions/ is a link out of the plan home: nothing is written through it.
  {
    const data = dataDir();
    writeRollout(data, OPENAI_CODEX_PROVIDER_ID);
    const plan = homeOf(data, CODEX_PLAN_PROVIDER_ID);
    fs.mkdirSync(plan, { recursive: true });
    const elsewhere = outside(data);
    fs.symlinkSync(elsewhere, path.join(plan, 'sessions'), 'dir');
    assert.equal(refusalOf(() => copy(data))?.code, CODEX_ROLLOUT_CODES.outside);
    assert.deepEqual(fs.readdirSync(elsewhere), [ROLLOUT_NAME]);
    assert.equal(fs.readFileSync(path.join(elsewhere, ROLLOUT_NAME), 'utf8'), 'outside body\n');
  }
  // The target file's place is held by a link: refused, the link's target untouched.
  {
    const data = dataDir();
    writeRollout(data, OPENAI_CODEX_PROVIDER_ID);
    const folder = path.join(homeOf(data, CODEX_PLAN_PROVIDER_ID), ...DATED);
    fs.mkdirSync(folder, { recursive: true });
    const elsewhere = outside(data);
    fs.symlinkSync(path.join(elsewhere, ROLLOUT_NAME), path.join(folder, ROLLOUT_NAME));
    assert.equal(refusalOf(() => copy(data))?.code, CODEX_ROLLOUT_CODES.outside);
    assert.equal(fs.readFileSync(path.join(elsewhere, ROLLOUT_NAME), 'utf8'), 'outside body\n');
  }
});

test('the copy is 0600 in 0700 folders, whatever the source had', posixOnly, () => {
  const data = dataDir();
  const source = writeRollout(data, OPENAI_CODEX_PROVIDER_ID);
  fs.chmodSync(source, 0o644);
  copy(data);
  const plan = homeOf(data, CODEX_PLAN_PROVIDER_ID);
  assert.equal(fs.statSync(path.join(plan, ...DATED, ROLLOUT_NAME)).mode & 0o777, 0o600);
  let dir = plan;
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  for (const segment of DATED) {
    dir = path.join(dir, segment);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700, segment);
  }
});

test('on Windows the target home gets the owner-only ACL the store code gives it, and no chmod is asked', () => {
  const data = path.resolve('/data');
  const calls = { acl: [], chmod: [], mkdir: [], copy: [], rename: [] };
  const sourceHome = codexHomeFor(data, CONV);
  const planHome = codexPlanHome(data);
  const dirent = (name, kind) => ({ name, isSymbolicLink: () => false, isDirectory: () => kind === 'dir', isFile: () => kind === 'file' });
  const stat = (kind) => ({ isSymbolicLink: () => false, isDirectory: () => kind === 'dir', isFile: () => kind === 'file' });
  const made = new Set([planHome]);
  const tree = new Map([
    [path.join(sourceHome, 'sessions'), [dirent('2026', 'dir')]],
    [path.join(sourceHome, 'sessions', '2026'), [dirent(ROLLOUT_NAME, 'file')]],
  ]);
  const sourceFile = path.join(sourceHome, 'sessions', '2026', ROLLOUT_NAME);
  const fsImpl = {
    lstatSync: (target) => {
      if (target === sourceFile) return stat('file');
      if (target === sourceHome || tree.has(target) || made.has(target)) return stat('dir');
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    realpathSync: (target) => target,
    readdirSync: (dir) => tree.get(dir) || [],
    mkdirSync: (dir, options) => { calls.mkdir.push([dir, options?.mode]); made.add(dir); },
    chmodSync: (target) => { calls.chmod.push(target); },
    copyFileSync: (from, to, flags) => { calls.copy.push([from, to, flags]); },
    renameSync: (from, to) => { calls.rename.push([from, to]); },
    rmSync: () => {},
  };
  const result = copyCodexRollout({
    dataDir: data,
    conversationId: CONV,
    threadId: THREAD,
    from: OPENAI_CODEX_PROVIDER_ID,
    to: CODEX_PLAN_PROVIDER_ID,
    fsImpl,
    platform: 'win32',
    env: { USERNAME: 'dev' },
    runAcl: (args) => calls.acl.push(args),
    pid: 7,
  });
  assert.equal(result.copied, true);
  assert.equal(calls.acl.length, 1, 'the plan home\'s owner-only ACL');
  assert.equal(calls.acl[0][0], planHome);
  assert.deepEqual(calls.chmod, []);
  assert.equal(calls.copy.length, 1);
  assert.equal(calls.copy[0][0], sourceFile);
  assert.equal(calls.copy[0][2], fs.constants.COPYFILE_EXCL);
  const target = path.join(planHome, 'sessions', '2026', ROLLOUT_NAME);
  assert.equal(calls.rename.length, 1);
  assert.equal(calls.rename[0][0], calls.copy[0][1]);
  assert.equal(calls.rename[0][1], target);
  assert.equal(path.dirname(calls.copy[0][1]), path.dirname(target));
});

test('an earlier copy of the thread in the target home is replaced, under any date', () => {
  const data = dataDir();
  writeRollout(data, OPENAI_CODEX_PROVIDER_ID, { body: 'newer\n' });
  writeRollout(data, CODEX_PLAN_PROVIDER_ID, { dated: ['sessions', '2026', '10', '20'], body: 'older\n' });
  copy(data);
  const plan = homeOf(data, CODEX_PLAN_PROVIDER_ID);
  assert.deepEqual(filesUnder(plan), [[...DATED, ROLLOUT_NAME].join('/')]);
  assert.equal(fs.readFileSync(path.join(plan, ...DATED, ROLLOUT_NAME), 'utf8'), 'newer\n');
});

test('remove() takes back the copy and nothing else', () => {
  const data = dataDir();
  const source = writeRollout(data, OPENAI_CODEX_PROVIDER_ID);
  const plan = homeOf(data, CODEX_PLAN_PROVIDER_ID);
  fs.mkdirSync(plan, { recursive: true });
  fs.writeFileSync(path.join(plan, 'auth.json'), '{"fake":true}');
  const result = copy(data);
  assert.equal(result.remove(), true);
  assert.deepEqual(filesUnder(plan), ['auth.json']);
  assert.equal(fs.readFileSync(source, 'utf8'), BODY);
});

test('a failed copy leaves no temporary file, and its error names no path and no content', () => {
  const data = dataDir();
  writeRollout(data, OPENAI_CODEX_PROVIDER_ID);
  const fsImpl = new Proxy(fs, {
    get(target, name) {
      if (name === 'renameSync') return () => { throw new Error(`EPERM: rename ${data} invented rollout line`); };
      const value = target[name];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const error = refusalOf(() => copy(data, { fsImpl }));
  assert.equal(error?.code, CODEX_ROLLOUT_CODES.failed);
  assert.deepEqual(filesUnder(homeOf(data, CODEX_PLAN_PROVIDER_ID)), []);
  for (const code of Object.values(CODEX_ROLLOUT_CODES)) {
    const text = `${new CodexRolloutError(code).message} ${new CodexRolloutError(code).stack}`.replace(/\(.*?\)|at .*$/gm, '');
    assert.equal(text.includes(THREAD), false, code);
    assert.equal(text.includes('invented rollout line'), false, code);
  }
  assert.equal(error.message.includes(data), false);
  assert.equal(error.message.includes('invented rollout line'), false);
  assert.equal(error.message.includes(THREAD), false);
});

test('the user\'s own Codex folder is never touched: a home holding the same thread\'s rollout and a sign-in stays unread', () => {
  const data = dataDir();
  const userHome = dataDir();
  const userCodex = path.join(userHome, '.codex');
  const userRollout = path.join(userCodex, ...DATED, ROLLOUT_NAME);
  fs.mkdirSync(path.dirname(userRollout), { recursive: true });
  fs.writeFileSync(userRollout, 'the user\'s own thread\n');
  fs.writeFileSync(path.join(userCodex, 'auth.json'), '{"tokens":"fake-user-sign-in"}');
  const before = filesUnder(userCodex).map((name) => [name, fs.statSync(path.join(userCodex, name)).mtimeMs]);
  writeRollout(data, OPENAI_CODEX_PROVIDER_ID);
  const touched = [];
  const fsImpl = new Proxy(fs, {
    get(target, name) {
      const value = target[name];
      if (typeof value !== 'function') return value;
      return (...args) => {
        for (const arg of args) if (typeof arg === 'string') touched.push(arg);
        return value.apply(target, args);
      };
    },
  });
  const env = { USERNAME: 'dev', HOME: userHome, USERPROFILE: userHome, CODEX_HOME: userCodex };
  copy(data, { fsImpl, env });
  copy(data, { fsImpl, env, from: CODEX_PLAN_PROVIDER_ID, to: OPENAI_CODEX_PROVIDER_ID });
  assert.ok(touched.length > 0);
  assert.deepEqual(touched.filter((name) => !name.startsWith(data)), [], 'every path lies in the relay\'s data folder');
  assert.deepEqual(filesUnder(userCodex).map((name) => [name, fs.statSync(path.join(userCodex, name)).mtimeMs]), before);
  assert.equal(fs.readFileSync(path.join(homeOf(data, CODEX_PLAN_PROVIDER_ID), ...DATED, ROLLOUT_NAME), 'utf8'), BODY);
});

test('no source file of the switch names the user\'s own Codex folder or asks for the home folder', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const files = [
    'openai-codex/codex-rollout-copy.mjs',
    'services/codex-billing-switch-service.mjs',
    'services/codex-billing-switch-wiring.mjs',
    'openai-codex-worker/codex-billing-resume.mjs',
    'public/app/codex-billing-toggle.mjs',
    'public/app/codex-billing-toggle-ui.js',
  ];
  for (const name of files) {
    const code = fs.readFileSync(path.join(root, name), 'utf8').split('\n').filter((line) => !/^\s*(\/\/|\*)/.test(line)).join('\n');
    assert.doesNotMatch(code, /['"`][^'"`]*\.codex\b/, name);
    assert.doesNotMatch(code, /homedir\(\)/, name);
  }
});
