import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { ensurePlanUsageSchema } from './plan-usage-service.mjs';
import {
  collectAboutTotals,
  createAboutService,
  readGitCommit,
  readInstalledPackageVersion,
  resolveBuildCommit,
} from './about-service.mjs';

const COMMIT_A = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const COMMIT_B = '0123456789abcdef0123456789abcdef01234567';

function fixtureDb() {
  const db = new Database(':memory:');
  applySchema(db);
  ensurePlanUsageSchema(db);
  const addConversation = db.prepare(`INSERT INTO conversations (id, title, archived, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`);
  const bind = db.prepare(`INSERT INTO runtime_sessions (id, conversation_id, runtime_key, provider_type, created_at, last_used_at) VALUES (?, ?, 'key', ?, ?, ?)`);
  const addMessage = db.prepare(`INSERT INTO messages (id, conversation_id, role, text, timestamp, executed_provider) VALUES (?, ?, ?, 'text', ?, ?)`);
  const at = '2026-03-02T10:00:00.000Z';
  addConversation.run('conv-fixture-report', 'report builder', 0, 'active', '2026-02-01T09:00:00.000Z', at);
  addConversation.run('conv-fixture-export', 'export tool', 1, 'active', '2026-02-10T09:00:00.000Z', at);
  addConversation.run('conv-fixture-plain', 'plain chat', 0, 'active', '2026-02-20T09:00:00.000Z', at);
  addConversation.run('conv-fixture-gone', 'deleted chat', 0, 'deleted', '2026-01-01T09:00:00.000Z', at);
  bind.run('rs-1', 'conv-fixture-report', 'claude', at, at);
  bind.run('rs-2', 'conv-fixture-export', 'cursor', at, at);
  let n = 0;
  const message = (conversationId, role, executedProvider = null) => addMessage.run(`m-${n += 1}`, conversationId, role, at, executedProvider);
  // Claude conversation: three turns, one of them run by Copilot.
  for (let i = 0; i < 3; i += 1) message('conv-fixture-report', 'user');
  message('conv-fixture-report', 'assistant');
  message('conv-fixture-report', 'assistant', 'claude');
  message('conv-fixture-report', 'assistant', 'github');
  // Cursor conversation: two turns.
  message('conv-fixture-export', 'user');
  message('conv-fixture-export', 'assistant');
  message('conv-fixture-export', 'assistant');
  // No binding: Copilot.
  message('conv-fixture-plain', 'user');
  message('conv-fixture-plain', 'assistant');
  message('conv-fixture-plain', 'assistant');
  return db;
}

test('the totals count conversations, messages and turns by the provider that ran them', async () => {
  const db = fixtureDb();
  let yields = 0;
  const totals = await collectAboutTotals(db, { chunkRows: 2, yieldToLoop: async () => { yields += 1; }, nowIso: () => 'now' });
  assert.deepEqual(totals.conversations, { total: 3, archived: 1, firstCreatedAt: '2026-02-01T09:00:00.000Z' });
  assert.equal(totals.messages, 12);
  assert.equal(totals.turns, 7);
  assert.deepEqual(totals.turnsByProvider, [
    { id: 'github', turns: 3 },
    { id: 'claude', turns: 2 },
    { id: 'cursor', turns: 2 },
  ]);
  assert.equal(totals.computedAt, 'now');
  // 12 rows in ranges of 2: the walk yields between every range.
  assert.ok(yields >= 5, `yielded ${yields} times`);
  // The same answer in one range.
  const single = await collectAboutTotals(db, { chunkRows: 1000, yieldToLoop: async () => {} });
  assert.equal(single.messages, 12);
  assert.deepEqual(single.turnsByProvider, totals.turnsByProvider);
});

test('an empty database has zero totals and no first conversation', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const totals = await collectAboutTotals(db, { yieldToLoop: async () => {} });
  assert.deepEqual(totals.conversations, { total: 0, archived: 0, firstCreatedAt: null });
  assert.equal(totals.messages, 0);
  assert.equal(totals.turns, 0);
  assert.deepEqual(totals.turnsByProvider, []);
  assert.deepEqual(totals.usage, {}, 'nothing stored, nothing reported');
});

test('usage totals sum what the providers reported and leave the others out', async () => {
  const db = fixtureDb();
  const at = '2026-03-02T10:00:00.000Z';
  db.prepare(`INSERT INTO message_usage_snapshots (response_message_id, conversation_id, premium_delta_used, captured_at) VALUES (?, ?, ?, ?)`).run('m-4', 'conv-fixture-report', 1, at);
  db.prepare(`INSERT INTO message_usage_snapshots (response_message_id, conversation_id, premium_delta_used, captured_at) VALUES (?, ?, ?, ?)`).run('m-6', 'conv-fixture-report', 0.33, at);
  db.prepare(`INSERT INTO message_usage_snapshots (response_message_id, conversation_id, premium_delta_used, captured_at) VALUES (?, ?, ?, ?)`).run('m-11', 'conv-fixture-plain', 0, at);
  const cycle = db.prepare(`INSERT INTO cursor_usage_cycle_totals (cycle_key, pool, raw_cost_cents, charged_cents, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, run_count, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  cycle.run('2026-02', 'included', 150, 0, 1000, 200, 50, 10, 1260, 3, at);
  cycle.run('2026-03', 'on-demand', 50, 25, 500, 100, 0, 0, 600, 1, at);
  db.prepare(`UPDATE runtime_sessions SET claude_cloud_cost_usd = ? WHERE id = ?`).run(0.42, 'rs-1');
  const { usage } = await collectAboutTotals(db, { yieldToLoop: async () => {} });
  assert.deepEqual(usage.github, { premiumRequests: 1.33, turns: 2 });
  assert.deepEqual(usage.cursor, {
    inputTokens: 1500,
    outputTokens: 300,
    cacheReadTokens: 50,
    cacheWriteTokens: 10,
    totalTokens: 1860,
    runs: 4,
    rawCostUsd: 2,
    chargedUsd: 0.25,
  });
  assert.deepEqual(usage['claude-cloud'], { costUsd: 0.42, sessions: 1 });
  assert.equal(usage.grok, undefined, 'Grok stored nothing');
});

test('every provider\'s tokens per turn, all time: the four kinds apart, unknown kept unknown, an own key apart', async () => {
  const db = fixtureDb();
  db.prepare(`INSERT INTO message_usage_snapshots (response_message_id, conversation_id, premium_delta_used, captured_at) VALUES (?, ?, ?, ?)`).run('m-4', 'conv-fixture-report', 1, '2026-03-02T10:00:00.000Z');
  const day = db.prepare(`
    INSERT INTO token_usage_days (day, provider, billing, model, source, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, turn_count, first_seen_at, last_seen_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'a', 'a', 'a')
  `);
  // Counts made up.
  day.run('2026-09-14', 'claude-api', '', 'claude-sonnet-5-5', 'backfill', 500, 50, null, 4000);
  day.run('2026-10-02', 'claude-api', '', 'claude-sonnet-5-5', 'turns', 10, 5, 300, 900);
  day.run('2026-10-02', 'github', '', 'gpt-5.5', 'turns', 70, 7, 0, 100);
  day.run('2026-10-03', 'github', 'byok-openai', 'gpt-5.5', 'turns', 40, 4, null, 60);
  day.run('2026-10-03', 'grok', '', 'grok-5', 'turns', 9, 1, null, null);
  const { usage } = await collectAboutTotals(db, { yieldToLoop: async () => {} });
  // Copied days and counted turns together: the copied days are flagged, with
  // the day the counted turns start (until then input holds cache writes).
  assert.deepEqual(usage['claude-api'], {
    tokens: { inputTokens: 510, outputTokens: 55, cacheWriteTokens: 300, cacheReadTokens: 4900, since: '2026-09-14', backfilled: true, firstTurnsDay: '2026-10-02' },
  });
  // The plan's premium requests stay; the own key's tokens are not mixed into the plan's.
  assert.deepEqual(usage.github, {
    premiumRequests: 1,
    turns: 1,
    tokens: { inputTokens: 70, outputTokens: 7, cacheWriteTokens: 0, cacheReadTokens: 100, since: '2026-10-02', backfilled: false, firstTurnsDay: '2026-10-02' },
    ownKeyTokens: [{ billing: 'byok-openai', inputTokens: 40, outputTokens: 4, cacheWriteTokens: null, cacheReadTokens: 60, since: '2026-10-03', backfilled: false, firstTurnsDay: '2026-10-03' }],
  });
  assert.deepEqual(usage.grok.tokens, { inputTokens: 9, outputTokens: 1, cacheWriteTokens: null, cacheReadTokens: null, since: '2026-10-03', backfilled: false, firstTurnsDay: '2026-10-03' });
});

test('a provider with copied days only is flagged, with no counted-turn day yet', async () => {
  const db = fixtureDb();
  db.prepare(`
    INSERT INTO token_usage_days (day, provider, billing, model, source, input_tokens, output_tokens, cache_read_tokens, turn_count, first_seen_at, last_seen_at, updated_at)
    VALUES ('2026-09-18', 'deepseek', '', 'deepseek-flash', 'backfill', 2000, 800, 7000, 5, 'a', 'a', 'a')
  `).run();
  const { usage } = await collectAboutTotals(db, { yieldToLoop: async () => {} });
  assert.deepEqual(usage.deepseek.tokens, {
    inputTokens: 2000, outputTokens: 800, cacheWriteTokens: null, cacheReadTokens: 7000, since: '2026-09-18', backfilled: true, firstTurnsDay: null,
  });
});

function fakeFs(files) {
  return {
    readFileSync(filePath) {
      if (Object.hasOwn(files, filePath)) return files[filePath];
      const error = new Error(`ENOENT: ${filePath}`);
      error.code = 'ENOENT';
      throw error;
    },
  };
}

// Both path flavours run on every machine: a linked worktree's gitdir is
// resolved, and on Windows that puts a drive letter in front of a rooted path.
for (const [flavour, pathImpl, demoRoot, gitdirOf] of [
  ['posix', path.posix, '/home/dev', (dir) => dir],
  // Git for Windows writes the gitdir pointer with forward slashes.
  ['win32', path.win32, 'C:\\Users\\dev', (dir) => dir.replaceAll('\\', '/')],
]) {
  test(`the commit is read from the checkout without running git (${flavour})`, () => {
    const read = (root, files) => readGitCommit(root, { fsImpl: fakeFs(files), pathImpl });
    const root = pathImpl.join(demoRoot, 'demo');
    const gitDir = pathImpl.join(root, '.git');
    const packedRefs = pathImpl.join(gitDir, 'packed-refs');
    // A branch with a loose ref.
    assert.equal(read(root, {
      [pathImpl.join(gitDir, 'HEAD')]: 'ref: refs/heads/main\n',
      [pathImpl.join(gitDir, 'refs', 'heads', 'main')]: `${COMMIT_A}\n`,
    }), COMMIT_A);
    // A packed ref.
    assert.equal(read(root, {
      [pathImpl.join(gitDir, 'HEAD')]: 'ref: refs/heads/feature/export\n',
      [packedRefs]: `# pack-refs with: peeled fully-peeled sorted\n${COMMIT_B} refs/heads/feature/export\n`,
    }), COMMIT_B);
    // A detached HEAD.
    assert.equal(read(root, { [pathImpl.join(gitDir, 'HEAD')]: `${COMMIT_B.toUpperCase()}\n` }), COMMIT_B);
    // A linked worktree: .git is a file, the branch ref is in the common dir.
    const linkedRoot = pathImpl.join(demoRoot, 'demo-wt');
    const linkedGitDir = pathImpl.join(gitDir, 'worktrees', 'demo-wt');
    assert.equal(read(linkedRoot, {
      [pathImpl.join(linkedRoot, '.git')]: `gitdir: ${gitdirOf(linkedGitDir)}\n`,
      [pathImpl.join(linkedGitDir, 'HEAD')]: 'ref: refs/heads/feature/export\n',
      [pathImpl.join(linkedGitDir, 'commondir')]: '../..\n',
      [pathImpl.join(gitDir, 'refs', 'heads', 'feature', 'export')]: `${COMMIT_A}\n`,
    }), COMMIT_A);
    // No checkout, or a ref that does not resolve.
    assert.equal(read(root, {}), null);
    assert.equal(read(root, { [pathImpl.join(gitDir, 'HEAD')]: 'ref: refs/heads/missing\n' }), null);
  });
}

test('an installed package falls back to a gitHead stamp, and to nothing', () => {
  const root = path.join(path.sep, 'home', 'dev', 'install');
  assert.equal(resolveBuildCommit(root, { fsImpl: fakeFs({
    [path.join(root, 'package.json')]: JSON.stringify({ version: '1.2.3', gitHead: COMMIT_B }),
  }) }), COMMIT_B);
  assert.equal(resolveBuildCommit(root, { fsImpl: fakeFs({
    [path.join(root, 'package.json')]: JSON.stringify({ version: '1.2.3' }),
  }) }), null);
  assert.equal(readInstalledPackageVersion(root, '@cursor/sdk', { fsImpl: fakeFs({
    [path.join(root, 'node_modules', '@cursor', 'sdk', 'package.json')]: JSON.stringify({ version: '1.0.36' }),
  }) }), '1.0.36');
  assert.equal(readInstalledPackageVersion(root, '@cursor/sdk', { fsImpl: fakeFs({}) }), null);
});

function aboutService(overrides = {}) {
  const db = overrides.db || fixtureDb();
  let clock = Date.parse('2026-03-02T12:00:00.000Z');
  let collected = 0;
  const service = createAboutService({
    db,
    version: '1.2.3',
    commit: COMMIT_A,
    installMethod: 'git-checkout',
    startedAt: '2026-03-02T11:00:00.000Z',
    getProviderSettings: () => ({
      github: { enabled: true },
      openai: { enabled: false },
      claude: { enabled: true },
      cursor: { enabled: true },
      grok: { enabled: false },
    }),
    getCachedCliProviders: () => ({
      copilot: { installed: true, version: '1.0.82', checkedAt: '2026-03-02T11:30:00.000Z' },
      claude: { installed: true, version: '2.1.251', checkedAt: '2026-03-02T11:30:00.000Z' },
      grok: { installed: false, version: null, checkedAt: null },
    }),
    listWorkers: () => [
      { conversationId: 'conv-fixture-report', status: 'ready', pid: 101 },
      { conversationId: 'conv-fixture-report', status: 'exited', pid: 102 },
      { conversationId: 'conv-fixture-export', status: 'processing', pid: 999 },
      { conversationId: null, status: 'starting', pid: 103 },
    ],
    isPidAlive: (pid) => pid !== 999,
    sdkVersions: { github: '1.0.17', claude: '0.3.292', cursor: '1.0.36' },
    getUpdateState: () => null,
    now: () => clock,
    collectTotals: async (database) => {
      collected += 1;
      return collectAboutTotals(database, { yieldToLoop: async () => {} });
    },
    ...overrides,
  });
  return { service, db, advance: (ms) => { clock += ms; }, collected: () => collected };
}

test('describe lists the enabled providers with versions and state', async () => {
  const { service } = aboutService();
  const about = await service.describe();
  assert.equal(about.version, '1.2.3');
  assert.equal(about.commit, COMMIT_A);
  assert.equal(about.startedAt, '2026-03-02T11:00:00.000Z');
  assert.equal(about.uptimeSeconds, 3600);
  assert.deepEqual(about.providers.map((row) => row.id), ['github', 'claude', 'cursor']);
  const [copilot, claude, cursor] = about.providers;
  assert.deepEqual(
    { cli: copilot.cliVersion, sdk: copilot.sdkVersion, state: copilot.state },
    { cli: '1.0.82', sdk: null, state: 'idle' },
  );
  assert.equal('engine' in copilot, false, 'Copilot has one engine, so About names none');
  assert.deepEqual(
    { cli: claude.cliVersion, sdk: claude.sdkVersion, state: claude.state, running: claude.runningWorkers },
    { cli: '2.1.251', sdk: '0.3.292', state: 'online', running: 1 },
  );
  assert.deepEqual(
    { cli: cursor.cliVersion, sdk: cursor.sdkVersion, state: cursor.state, running: cursor.runningWorkers },
    { cli: null, sdk: '1.0.36', state: 'idle', running: 0 },
    'a worker whose process is gone does not count',
  );
  assert.equal(about.relay.runningWorkers, 2, 'the Claude worker and the unassigned one');
  assert.equal(about.relay.uptimeSeconds, 3600);
  assert.equal(about.stats.conversations, 3);
  assert.equal(about.stats.firstConversationAt, '2026-02-01T09:00:00.000Z');
  assert.equal(about.stats.turns, 7);
  assert.deepEqual(about.stats.turnsByProvider.map((row) => row.label), ['GitHub Copilot', 'Claude Code', 'Cursor']);
});

test('Copilot runs the SDK the Copilot CLI ships: the CLI version, no package', async () => {
  const { service } = aboutService({
    getProviderSettings: () => ({ github: { enabled: true } }),
    listWorkers: () => [],
    // A stale caller's version for Copilot is not shown either.
    sdkVersions: { github: '1.0.17', claude: '0.3.292', cursor: '1.0.36' },
  });
  const [copilot] = (await service.describe()).providers;
  assert.deepEqual(
    { cli: copilot.cliVersion, sdkPackage: copilot.sdkPackage, sdk: copilot.sdkVersion, state: copilot.state },
    { cli: '1.0.82', sdkPackage: null, sdk: null, state: 'idle' },
  );
});

test('OpenAI is online by its own workers, like every other provider', async () => {
  const { service } = aboutService({
    getProviderSettings: () => ({ github: { enabled: true }, openai: { enabled: true } }),
    listWorkers: () => [],
  });
  const rows = (await service.describe()).providers;
  assert.deepEqual(rows.map((row) => [row.id, row.state, row.runningWorkers]), [['github', 'idle', 0], ['openai', 'idle', 0]]);
});

test('the Gemini API is listed when on, as "Gemini API" with the Gen AI SDK from the store', async () => {
  const { service } = aboutService({
    getProviderSettings: () => ({ gemini: { enabled: true }, 'gemini-plan': { enabled: true } }),
    listWorkers: () => [],
    getAgentSdkStatus: () => ({
      root: '/srv/fixture/sdks',
      host: { platform: 'linux', arch: 'x64', libc: 'glibc' },
      sdks: { gemini: { id: 'gemini', state: 'ready', pinned: '3.12.0', installed: '3.12.0' } },
    }),
  });
  const rows = (await service.describe()).providers;
  assert.deepEqual(rows.map((row) => [row.id, row.label, row.sdkPackage, row.sdkVersion]), [
    ['gemini', 'Gemini API', '@google/genai', '3.12.0'],
    ['gemini-plan', 'Antigravity (Google AI plan)', null, null], // i18n-ignore: product name, about-service.mjs does not translate it
  ]);
});

test('the installed SDK versions come from the agent SDK store, read for each answer', async () => {
  let claudeInstalled = '0.4.1';
  let reads = 0;
  const { service } = aboutService({
    getAgentSdkStatus: () => {
      reads += 1;
      return {
        root: '/srv/fixture/sdks',
        host: { platform: 'linux', arch: 'x64', libc: 'glibc' },
        sdks: {
          claude: { id: 'claude', state: claudeInstalled ? 'ready' : 'missing', pinned: '0.4.1', installed: claudeInstalled },
          cursor: { id: 'cursor', state: 'ready', pinned: '1.5.0', installed: '1.5.0' },
        },
      };
    },
  });
  const first = (await service.describe()).providers;
  assert.equal(first.find((row) => row.id === 'claude').sdkVersion, '0.4.1');
  assert.equal(first.find((row) => row.id === 'claude').sdkPackage, '@anthropic-ai/claude-agent-sdk');
  assert.equal(first.find((row) => row.id === 'cursor').sdkVersion, '1.5.0');
  assert.equal(first.find((row) => row.id === 'github').sdkVersion, null);
  assert.equal(reads, 1, 'one snapshot per answer');

  // Not in the store (a git checkout runs a hand-installed copy then): the
  // package's own copy, as the loader would take it.
  claudeInstalled = null;
  const second = (await service.describe()).providers;
  assert.equal(second.find((row) => row.id === 'claude').sdkVersion, '0.3.292');
  assert.equal(reads, 2);
});

test('without a store, or with one that fails, the versions come from node_modules', async () => {
  const root = path.join(path.sep, 'srv', 'fixture', 'oar');
  const packageJson = (name, version) => [path.join(root, 'node_modules', ...name.split('/'), 'package.json'), JSON.stringify({ version })];
  const fsImpl = fakeFs(Object.fromEntries([
    packageJson('@anthropic-ai/claude-agent-sdk', '0.3.300'),
    packageJson('@cursor/sdk', '1.0.40'),
    packageJson('@github/copilot-sdk', '1.0.20'),
  ]));
  for (const getAgentSdkStatus of [undefined, () => { throw new Error('store gone'); }, () => null]) {
    const { service } = aboutService({
      sdkVersions: null,
      packageRoot: root,
      fsImpl,
      getAgentSdkStatus,
      getProviderSettings: () => ({ github: { enabled: true }, claude: { enabled: true }, cursor: { enabled: true } }),
    });
    const rows = (await service.describe()).providers;
    assert.deepEqual(rows.map((row) => [row.id, row.sdkVersion]), [['github', null], ['claude', '0.3.300'], ['cursor', '1.0.40']]);
  }
});

test('the totals are kept for a minute and read once for concurrent callers', async () => {
  const { service, db, advance, collected } = aboutService();
  await Promise.all([service.describe(), service.describe()]);
  assert.equal(collected(), 1);
  db.prepare(`INSERT INTO messages (id, conversation_id, role, text, timestamp) VALUES ('m-new', 'conv-fixture-plain', 'assistant', 'later', '2026-03-02T12:00:00.000Z')`).run();
  advance(30_000);
  assert.equal((await service.describe()).stats.turns, 7, 'still the cached totals');
  assert.equal(collected(), 1);
  advance(31_000);
  assert.equal((await service.describe()).stats.turns, 8);
  assert.equal(collected(), 2);
});

test('update facts show only while the opt-in check is on', async () => {
  const state = (check, checkKilled = false) => () => ({ runningVersion: '1.2.3', checkKilled, check });
  const off = await aboutService({ getUpdateState: state({ autoCheckEnabled: false, available: true, version: '1.3.0', notesUrl: 'https://example.test/notes' }) }).service.describe();
  assert.deepEqual(off.update, { checkEnabled: false, checkKilled: false, available: false, latestVersion: null, notesUrl: null, lastCheckedAt: null });
  const on = await aboutService({ getUpdateState: state({ autoCheckEnabled: true, available: true, version: '1.3.0', notesUrl: 'https://example.test/notes', lastCheckedAt: '2026-03-02T08:00:00.000Z' }) }).service.describe();
  assert.deepEqual(on.update, { checkEnabled: true, checkKilled: false, available: true, latestVersion: '1.3.0', notesUrl: 'https://example.test/notes', lastCheckedAt: '2026-03-02T08:00:00.000Z' });
  const current = await aboutService({ getUpdateState: state({ autoCheckEnabled: true, available: false, version: null, lastCheckedAt: '2026-03-02T08:00:00.000Z' }) }).service.describe();
  assert.equal(current.update.available, false);
  assert.equal(current.update.lastCheckedAt, '2026-03-02T08:00:00.000Z');
  const killed = await aboutService({ getUpdateState: () => ({ checkKilled: true, check: null }) }).service.describe();
  assert.equal(killed.update.checkEnabled, false);
  assert.equal(killed.update.checkKilled, true);
});

test('the database size counts the database file and its WAL', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-about-'));
  try {
    const dbPath = path.join(dir, 'relay.db');
    const db = new Database(dbPath);
    db.pragma('synchronous = OFF');
    db.pragma('journal_mode = WAL');
    applySchema(db);
    db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv-fixture-size', 'size', '2026-03-02T10:00:00.000Z', '2026-03-02T10:00:00.000Z')`).run();
    const { service } = aboutService({ db, dbPath });
    const { relay } = await service.describe();
    const expectedFile = fs.statSync(dbPath).size;
    const expectedWal = fs.existsSync(`${dbPath}-wal`) ? fs.statSync(`${dbPath}-wal`).size : 0;
    assert.equal(relay.dbFileBytes, expectedFile);
    assert.equal(relay.walBytes, expectedWal);
    assert.equal(relay.dbBytes, expectedFile + expectedWal);
    assert.ok(relay.dbBytes > 0);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('About names the database file it runs on by its full path, oar.db or copilot.db', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-about-'));
  try {
    for (const name of ['oar.db', 'copilot.db']) {
      const dbPath = path.join(dir, name);
      const db = new Database(dbPath);
      db.pragma('synchronous = OFF');
      applySchema(db);
      const { relay } = await aboutService({ db, dbPath }).service.describe();
      assert.equal(relay.dbPath, dbPath, name);
      assert.ok(relay.dbBytes > 0, name);
      db.close();
    }
    const db = new Database(':memory:');
    applySchema(db);
    assert.equal((await aboutService({ db }).service.describe()).relay.dbPath, null, 'none known: null');
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('About carries one line on the database backups: the last result and how many are kept, not the listing', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const describeBackups = () => ({
    enabled: true, keep: 2, dir: '/home/dev/.oar/backups', problem: null, warnings: [],
    lastResult: { status: 'written', at: '2026-11-03T09:15:00.000Z', file: 'oar-0.9.19-20261103-091500-pre-update.db', bytes: 368050176 },
    own: [{ file: 'a' }, { file: 'b' }], changed: [], others: [{ name: 'main-0.9.19.db', bytes: 1 }],
  });
  const { backups } = await aboutService({ db, describeBackups }).service.describe();
  assert.deepEqual(backups, {
    enabled: true, keep: 2, dir: '/home/dev/.oar/backups', problem: null, kept: 2,
    lastResult: { status: 'written', at: '2026-11-03T09:15:00.000Z', file: 'oar-0.9.19-20261103-091500-pre-update.db', bytes: 368050176 },
  });
  assert.equal((await aboutService({ db, describeBackups: () => { throw new Error('x'); } }).service.describe()).backups, null);
  assert.equal((await aboutService({ db }).service.describe()).backups, null);
  db.close();
});

test('About counts the running workers on the relay\'s build and on another one', async () => {
  const relayBuildId = '1.2.3+a1b2c3d4e5f6';
  const listWorkers = () => [
    { conversationId: 'conv-fixture-report', status: 'ready', pid: 101, buildId: relayBuildId },
    { conversationId: 'conv-fixture-report', status: 'processing', pid: 104, buildId: '1.2.2+0123456789ab' },
    // Too old to state a build id at all, heartbeating and past the grace:
    // another build too.
    { sdkSessionId: 'sid-fixture-silent', conversationId: null, status: 'ready', pid: 103, buildId: null, startedAt: '2026-03-02T11:00:00.000Z' },
    // Still starting, no id stated yet: not counted as another build.
    { sdkSessionId: 'sid-fixture-fresh', conversationId: null, status: 'starting', pid: 106, buildId: null, startedAt: '2026-03-02T11:59:58.000Z' },
    // Gone or exited workers are not running, whatever their build.
    { conversationId: 'conv-fixture-export', status: 'processing', pid: 999, buildId: '1.2.2+0123456789ab' },
    { conversationId: 'conv-fixture-export', status: 'exited', pid: 105, buildId: null },
  ];
  const { service } = aboutService({ buildId: relayBuildId, listWorkers, hasHeartbeated: (sid) => sid === 'sid-fixture-silent' });
  assert.deepEqual((await service.describe()).workers, { total: 4, onThisBuild: 2, onOtherBuild: 2 });

  const unknown = aboutService({ listWorkers });
  assert.deepEqual(
    (await unknown.service.describe()).workers,
    { total: 4, onThisBuild: null, onOtherBuild: null },
    'a relay that does not know its own build id does not guess',
  );

  const none = aboutService({ buildId: relayBuildId, listWorkers: () => [] });
  assert.deepEqual((await none.service.describe()).workers, { total: 0, onThisBuild: 0, onOtherBuild: 0 });
});
