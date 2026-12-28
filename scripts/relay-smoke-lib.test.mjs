// The rules of scripts/relay-smoke-lib.mjs: the result table and its exit
// code (SKIP alone exits 0, any FAIL exits 1, SKIP never counts as PASS), the
// JSON summary's shape, the redaction of key-shaped text from every row,
// line and summary, and the guard that refuses folders a live relay uses.
// Every key here is obviously fake.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  FAIL, PASS, SKIP, REDACTED, SUMMARY_SCHEMA,
  accountHomedir, buildSummary, claudeConfigDirProblem, createCleanups, createResults, dropDatabaseFiles, finishStateRoot, formatRow, isInsideDir,
  SOCKET_PATH_MAX, liveRelayDirs, runPart, parseArgs, redact, scratchPathProblems, summarize, tmuxDirProblem, tmuxSocketPath, treeKillCommand,
} from './relay-smoke-lib.mjs';

const FAKE_SAVED = ['fake', 'saved', 'value', 'for', 'tests'].join('-');
const FAKE_SHAPES = [
  ['sk', 'ant', 'api03', 'FAKEfake0000fake1111fake2222'].join('-'),
  ['sk', 'proj', 'FAKE0000fake1111FAKE2222'].join('-'),
  `AIza${'FAKE0fake1FAKE2fake3FAKE4f'}`,
  `xai-${'FAKE0fake1FAKE2fake'}`,
  `oarc1_${'FAKEfake0000fake'}`,
  `Q2xhdWRl${'FAKE0fake1FAKE2fake3FAKE4fake5FAKE6'}`,
];

describe('the result table', () => {
  it('exits 0 for PASS and SKIP alone and counts SKIP as SKIP, never PASS', () => {
    const results = createResults();
    results.add('relay', 'boot', PASS);
    results.add('deepseek', 'turn', SKIP, 'no key');
    const totals = summarize(results.rows);
    assert.deepEqual(totals, { pass: 1, fail: 0, skip: 1, exitCode: 0 });
  });

  it('exits 1 on any FAIL', () => {
    const results = createResults();
    results.add('relay', 'boot', PASS);
    results.add('openai-api', 'binding', FAIL, 'bound as openai');
    results.add('claude', 'turn', SKIP, 'no login');
    assert.equal(summarize(results.rows).exitCode, 1);
    assert.equal(summarize(results.rows).fail, 1);
  });

  it('refuses an unknown status', () => {
    assert.throws(() => createResults().add('relay', 'boot', 'OK'), /unknown status/);
  });

  it('skipAll marks every check SKIP with the reason', () => {
    const results = createResults();
    results.skipAll('gemini', ['turn', 'steer'], 'no key given');
    assert.deepEqual(results.rows.map((row) => [row.check, row.status, row.reason]), [['turn', SKIP, 'no key given'], ['steer', SKIP, 'no key given']]);
    assert.equal(summarize(results.rows).pass, 0);
  });
});

describe('redaction', () => {
  it('takes out every key shape and the saved values', () => {
    for (const shape of FAKE_SHAPES) {
      const out = redact(`error: key ${shape} refused`);
      assert.ok(!out.includes(shape), shape.slice(0, 6));
      assert.ok(out.includes(REDACTED));
    }
    assert.equal(redact(`saved ${FAKE_SAVED} here`, [FAKE_SAVED]), `saved ${REDACTED} here`);
  });

  it('keeps a path whole and takes a key out of one', () => {
    const kept = '/home/dev/scratch/relay-smoke/runs/copilot-remote-e2e-FhL2VR/data';
    assert.equal(redact(`kept ${kept}`), `kept ${kept}`);
    const key = 'Q2xhdWRlFAKE0fake1FAKE2fake3FAKE4fake5FAKE6';
    assert.equal(redact(`/srv/${key}/x`), `/srv/${REDACTED}/x`);
  });

  it('keeps commit ids and ordinary words', () => {
    const sha = '9aa99a6c0cf15a166c8e417c0bf5aacb6b62a78c';
    assert.equal(redact(`commit ${sha}`), `commit ${sha}`);
    assert.equal(redact('the turn ended with a reply'), 'the turn ended with a reply');
  });

  it('reaches the row reason, the printed line and the summary', () => {
    const secrets = [FAKE_SAVED];
    const results = createResults({ secrets: () => secrets });
    const row = results.add('claude-api', 'turn', FAIL, `HTTP 401 for ${FAKE_SHAPES[0]} and ${FAKE_SAVED}`, { detail: { text: FAKE_SHAPES[2] } });
    const line = formatRow(row, secrets);
    const summary = JSON.stringify(buildSummary({ rows: results.rows, startedAt: 't0', endedAt: 't1', secrets }));
    for (const text of [JSON.stringify(row), line, summary]) {
      for (const secret of [FAKE_SHAPES[0], FAKE_SHAPES[2], FAKE_SAVED]) assert.ok(!text.includes(secret));
    }
  });
});

describe('the JSON summary', () => {
  it('has the schema, totals, exit code, costs and one entry per row', () => {
    const results = createResults();
    results.add('relay', 'boot', PASS, '', { ms: 1200 });
    results.add('deepseek', 'turn', PASS, 'replied', { costUsd: 0.0012 });
    results.add('gemini', 'turn', SKIP, 'no key');
    const summary = buildSummary({ rows: results.rows, commit: 'abc', platform: 'linux', startedAt: 'a', endedAt: 'b', providers: ['deepseek', 'gemini'], costs: { deepseek: 0.0012 } });
    assert.equal(summary.schema, SUMMARY_SCHEMA);
    assert.deepEqual(summary.totals, { pass: 2, fail: 0, skip: 1 });
    assert.equal(summary.exitCode, 0);
    assert.deepEqual(summary.costUsd, { deepseek: 0.0012 });
    assert.equal(summary.results.length, 3);
    assert.deepEqual(Object.keys(summary.results[1]).sort(), ['check', 'costUsd', 'provider', 'reason', 'status']);
  });

  it('prints the cost when a row has one', () => {
    const row = createResults().add('deepseek', 'turn', PASS, 'replied', { costUsd: 0.0012 });
    assert.match(formatRow(row), /^PASS\s+deepseek\s+turn\s+replied \(cost \$0\.0012\)$/);
  });
});

describe('the scratch guard', () => {
  // POSIX paths throughout: these cases pass platform 'linux', so a host
  // path.resolve (a drive prefix on Windows) would not match them.
  const scratchRoot = path.posix.resolve('/tmp/relay-smoke-test/run-1');
  const scratchEnv = {
    COPILOT_WEB_RELAY_DATA_DIR: path.posix.join(scratchRoot, 'data'),
    COPILOT_WEB_RELAY_CONFIG: path.posix.join(scratchRoot, 'config.json'),
    HOME: scratchRoot,
  };
  const live = [path.posix.resolve('/home/dev/.oar'), path.posix.resolve('/srv/relay-data')];

  it('accepts a relay pinned inside its scratch root', () => {
    assert.deepEqual(scratchPathProblems({ scratchRoot, env: scratchEnv, liveDirs: live, platform: 'linux' }), []);
  });

  it('refuses an unset data folder or config', () => {
    const problems = scratchPathProblems({ scratchRoot, env: { ...scratchEnv, COPILOT_WEB_RELAY_DATA_DIR: '', COPILOT_WEB_RELAY_CONFIG: undefined }, liveDirs: live, platform: 'linux' });
    assert.ok(problems.includes('COPILOT_WEB_RELAY_DATA_DIR is unset'));
    assert.ok(problems.includes('COPILOT_WEB_RELAY_CONFIG is unset'));
  });

  it('refuses the live relay data folder', () => {
    const problems = scratchPathProblems({ scratchRoot, env: { ...scratchEnv, COPILOT_WEB_RELAY_DATA_DIR: '/srv/relay-data' }, liveDirs: live, platform: 'linux' });
    assert.ok(problems.some((line) => /DATA_DIR points into a live relay folder/.test(line)));
    assert.ok(problems.some((line) => /DATA_DIR is outside the scratch root/.test(line)));
  });

  it('refuses a scratch root inside a live folder, or holding one', () => {
    assert.ok(scratchPathProblems({ scratchRoot: '/home/dev/.oar/smoke', env: { COPILOT_WEB_RELAY_DATA_DIR: '/home/dev/.oar/smoke/d', COPILOT_WEB_RELAY_CONFIG: '/home/dev/.oar/smoke/c.json', HOME: '/home/dev/.oar/smoke' }, liveDirs: live, platform: 'linux' }).length > 0);
    assert.ok(scratchPathProblems({ scratchRoot: '/home/dev', env: { COPILOT_WEB_RELAY_DATA_DIR: '/home/dev/d', COPILOT_WEB_RELAY_CONFIG: '/home/dev/c.json', HOME: '/home/dev' }, liveDirs: live, platform: 'linux' })
      .some((line) => /live relay folder is inside the scratch root/.test(line)));
  });

  it('compares Windows paths without case', () => {
    assert.equal(isInsideDir('C:\\Users\\dev\\AppData\\Roaming\\oar', 'c:\\users\\DEV\\appdata\\roaming\\OAR\\data', 'win32'), true);
    assert.equal(isInsideDir('C:\\Users\\dev\\AppData\\Roaming\\oar', 'C:\\Users\\dev\\AppData\\Roaming\\oar-other', 'win32'), false);
    assert.equal(isInsideDir('/home/dev/.oar', '/home/dev/.OAR/data', 'linux'), false);
  });

  it('lists the folders the host environment names as live', () => {
    const dirs = liveRelayDirs({ hostEnv: { COPILOT_WEB_RELAY_DATA_DIR: '/srv/relay-data', COPILOT_WEB_RELAY_CONFIG: '/srv/relay-config/config.json' }, platform: 'linux', homedir: '/home/dev', extra: ['/srv/other'] });
    for (const dir of ['/srv/relay-data', '/srv/relay-config', '/srv/other']) assert.ok(dirs.includes(path.resolve(dir)), dir);
  });
});

describe('parseArgs', () => {
  it('reads flags, values, inline values and repeats', () => {
    assert.deepEqual(parseArgs(['--keep', '--json', 'out.json', '--key-file=deepseek=/k', '--key-file', 'gemini=/g'], { flags: ['keep'], values: ['json'], repeated: ['key-file'] }),
      { keep: true, json: 'out.json', 'key-file': ['deepseek=/k', 'gemini=/g'] });
    assert.throws(() => parseArgs(['--json'], { values: ['json'] }), /needs a value/);
  });

  it('refuses an unknown flag, a bare word, a bare -- and a value on a flag', () => {
    const spec = { flags: ['keep'], values: ['json'], repeated: ['key-file'] };
    assert.throws(() => parseArgs(['--kep'], spec), /unknown flag --kep/);
    assert.throws(() => parseArgs(['--static-onyl', 'x'], spec), /unknown flag/);
    assert.throws(() => parseArgs(['out.json'], spec), /unexpected argument/);
    assert.throws(() => parseArgs(['--', '--keep'], spec), /unexpected argument/);
    assert.throws(() => parseArgs(['--keep=no'], spec), /takes no value/);
  });
});

describe('the account home and its Claude login', () => {
  it('takes the home from the user database, not $HOME', () => {
    assert.equal(accountHomedir({ userInfo: () => ({ homedir: '/home/dev' }), homedir: () => '/scratch/home' }), '/home/dev');
    assert.equal(accountHomedir({ userInfo: () => { throw new Error('no passwd entry'); }, homedir: () => '/scratch/home' }), '/scratch/home');
  });

  it('counts the relay folders of the real home and of $HOME', () => {
    const dirs = liveRelayDirs({ hostEnv: { HOME: '/scratch/home' }, platform: 'linux', homedir: '/home/dev' });
    // liveRelayDirs resolves its result with the host's path rules (a drive
    // prefix on Windows), so compare against the host-resolved homes.
    const under = (home) => path.resolve(home) + path.sep;
    assert.ok(dirs.some((dir) => dir.startsWith(under('/home/dev'))), dirs.join(', '));
    assert.ok(dirs.some((dir) => dir.startsWith(under('/scratch/home'))), dirs.join(', '));
  });

  it('refuses the real ~/.claude while $HOME points elsewhere, $CLAUDE_CONFIG_DIR, and relay folders', () => {
    const options = { homes: ['/home/dev', '/scratch/home'], claudeConfigDir: '/opt/claude-login', liveDirs: ['/srv/relay-data', '/home/dev/.oar'], platform: 'linux' };
    for (const dir of ['/home/dev/.claude', '/home/dev/.claude/sub', '/home/dev', '/scratch/home/.claude', '/opt/claude-login', '/opt']) {
      assert.match(String(claudeConfigDirProblem(dir, options)), /own Claude login/, dir);
    }
    for (const dir of ['/srv/relay-data', '/srv/relay-data/x', '/srv', '/home/dev/.oar/claude']) {
      assert.match(String(claudeConfigDirProblem(dir, { ...options, homes: [], claudeConfigDir: '' })), /relay folder/, dir);
    }
    assert.equal(claudeConfigDirProblem('/srv/smoke-login/.claude', options), null);
    assert.match(String(claudeConfigDirProblem('C:\\Users\\Dev\\.CLAUDE', { homes: ['C:\\Users\\dev'], platform: 'win32' })), /own Claude login/);
  });
});

describe('the Claude login guard by default', () => {
  it('refuses the real home\'s ~/.claude while $HOME points into a scratch', () => {
    const real = path.join(os.userInfo().homedir, '.claude');
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
    const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-smoke-home-'));
    try {
      process.env.HOME = scratchHome;
      process.env.USERPROFILE = scratchHome;
      delete process.env.CLAUDE_CONFIG_DIR;
      assert.match(String(claudeConfigDirProblem(real)), /own Claude login/);
      assert.match(String(claudeConfigDirProblem(path.join(scratchHome, '.claude'))), /own Claude login/);
      process.env.CLAUDE_CONFIG_DIR = path.join(scratchHome, 'login');
      assert.match(String(claudeConfigDirProblem(path.join(scratchHome, 'login'))), /own Claude login/);
      assert.equal(claudeConfigDirProblem(path.join(scratchHome, 'other', 'smoke-login')), null);
    } finally {
      for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      fs.rmSync(scratchHome, { recursive: true, force: true });
    }
  });
});

describe('a kept state root', () => {
  const make = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-smoke-keep-'));
    const data = path.join(root, 'data');
    fs.mkdirSync(data);
    for (const name of ['oar.db', 'oar.db-wal', 'oar.db-shm', 'copilot.db-journal', 'uploads.txt']) fs.writeFileSync(path.join(data, name), 'x');
    fs.writeFileSync(path.join(root, 'relay.log'), 'x');
    return { root, data };
  };

  it('is kept without its database files, the rest stays', () => {
    const { root, data } = make();
    try {
      let cleaned = false;
      const result = finishStateRoot({ keep: true, stateRoot: root, dataDir: data, cleanup: () => { cleaned = true; } });
      assert.deepEqual(result, { kept: true, failed: [] });
      assert.equal(cleaned, false);
      assert.deepEqual(fs.readdirSync(data).sort(), ['uploads.txt']);
      assert.ok(fs.existsSync(path.join(root, 'relay.log')));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('without --keep is cleaned up and nothing else', () => {
    let cleaned = 0;
    assert.deepEqual(finishStateRoot({ keep: false, stateRoot: '/nowhere', dataDir: '/nowhere/data', cleanup: () => { cleaned += 1; } }), { kept: false, failed: [] });
    assert.equal(cleaned, 1);
  });

  it('names every database file it could not delete, and a data folder outside the root', () => {
    const { root, data } = make();
    try {
      const stuck = { ...fs, rmSync: () => {} };
      const { failed } = dropDatabaseFiles({ stateRoot: root, dataDir: data, fsImpl: stuck });
      assert.deepEqual(failed.map((file) => path.basename(file)).sort(), ['copilot.db-journal', 'oar.db', 'oar.db-shm', 'oar.db-wal']);
      assert.equal(dropDatabaseFiles({ stateRoot: root, dataDir: os.tmpdir() }).failed.length, 1);
      assert.equal(finishStateRoot({ keep: true, stateRoot: root, dataDir: data, cleanup: () => {}, fsImpl: stuck }).failed.length, 4);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('a part of the run', () => {
  it('turns a throw into a FAIL row with its first line, and gives the value otherwise', async () => {
    const results = createResults();
    assert.equal(await runPart(results, 'live', async () => { throw new Error('No free test port at or above 49152\nstack'); }), null);
    assert.deepEqual(results.rows.map((row) => [row.provider, row.check, row.status, row.reason]),
      [['relay', 'live', 'FAIL', 'the live part stopped: No free test port at or above 49152']]);
    assert.equal(summarize(results.rows).exitCode, 1);
    assert.deepEqual(await runPart(results, 'live', async () => ({ deepseek: 0.01 })), { deepseek: 0.01 });
    assert.equal(results.rows.length, 1);
  });
});

describe('a process left behind', () => {
  it('ends a worker with its tree on Windows, and leaves the other systems to a signal', () => {
    assert.deepEqual(treeKillCommand(4100, { platform: 'win32', systemRoot: 'D:\\Win' }),
      ['D:\\Win\\System32\\taskkill.exe', ['/T', '/F', '/PID', '4100']]);
    assert.equal(treeKillCommand(4100, { platform: 'win32', systemRoot: '' })[0], 'C:\\Windows\\System32\\taskkill.exe');
    assert.equal(treeKillCommand(4100, { platform: 'linux' }), null);
    assert.equal(treeKillCommand(0, { platform: 'win32' }), null);
    assert.equal(treeKillCommand('4100; x', { platform: 'win32' }), null);
  });
});

describe('the tmux socket folder', () => {
  it('takes a scratch whose socket path fits, refuses a deeper one, and asks nothing on Windows', () => {
    assert.equal(tmuxDirProblem({ scratchParent: '/home/dev/agents/scratch/ps', uid: 1000, platform: 'linux' }), null);
    const deep = `/home/dev/agents/scratch/${'d'.repeat(60)}/scratch`;
    assert.match(String(tmuxDirProblem({ scratchParent: deep, uid: 1000, platform: 'linux' })), /too deep for the relay's tmux socket .*pass a shorter --scratch/);
    assert.equal(tmuxDirProblem({ scratchParent: deep, uid: 1000, platform: 'win32' }), null);
    assert.equal(tmuxDirProblem({ scratchParent: deep, uid: undefined, platform: 'linux' }), null);
  });

  it('draws the line at the longest socket path a Unix socket takes', () => {
    const fixed = tmuxSocketPath('/t-XXXXXX', 1000).length;
    const fits = `/${'a'.repeat(SOCKET_PATH_MAX - fixed - 1)}`;
    assert.equal(tmuxSocketPath(`${fits}/t-XXXXXX`, 1000).length, SOCKET_PATH_MAX);
    assert.equal(tmuxDirProblem({ scratchParent: fits, uid: 1000, platform: 'linux' }), null);
    assert.ok(tmuxDirProblem({ scratchParent: `${fits}a`, uid: 1000, platform: 'linux' }));
    assert.ok(SOCKET_PATH_MAX <= 103, 'under the 104 bytes macOS allows, NUL included');
  });
});

describe('clean-up on a stop', () => {
  it('runs every pending clean-up once on a signal, newest first, then exits with its code', async () => {
    const handlers = {};
    let exited = null;
    const cleanups = createCleanups({ on: (signal, fn) => { handlers[signal] = fn; }, exit: (code) => { exited = code; } });
    const ran = [];
    cleanups.add(() => ran.push('relay A'));
    const b = cleanups.add(() => ran.push('relay B'));
    await handlers.SIGTERM();
    assert.deepEqual(ran, ['relay B', 'relay A']);
    assert.equal(exited, 143);
    await b();
    assert.deepEqual(ran, ['relay B', 'relay A']);
  });

  it('runs them on SIGHUP and SIGINT too, with their own codes', async () => {
    for (const [signal, code] of [['SIGHUP', 129], ['SIGINT', 130]]) {
      const handlers = {};
      let exited = null;
      const cleanups = createCleanups({ on: (name, fn) => { handlers[name] = fn; }, exit: (value) => { exited = value; } });
      const ran = [];
      cleanups.add(() => ran.push(signal));
      await handlers[signal]();
      assert.deepEqual(ran, [signal]);
      assert.equal(exited, code);
    }
  });

  it('does not run again on a signal after the normal path ran it', async () => {
    const handlers = {};
    const cleanups = createCleanups({ on: (signal, fn) => { handlers[signal] = fn; }, exit: () => {} });
    let count = 0;
    const run = cleanups.add(() => { count += 1; });
    await run();
    await handlers.SIGINT();
    assert.equal(count, 1);
    assert.equal(cleanups.size, 0);
  });
});
