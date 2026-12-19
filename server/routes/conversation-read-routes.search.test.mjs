import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createSessionWorkerRegistry } from '../services/session-worker-registry-service.mjs';
import { registerSessionsRoutes } from './sessions-routes.mjs';
import { MessageSearchError } from '../services/message-search-service.mjs';

// GET /api/search/messages on a real schema: the query language of
// message-search-query.mjs as FTS5 answers it (messages_fts), and the scope
// (the whole relay, or one conversation with conversationId).

function createMockApp() {
  const routes = new Map();
  const record = (method) => (routePath, ...handlers) => {
    routes.set(`${method} ${routePath}`, handlers[handlers.length - 1]);
  };
  return {
    routes,
    get: record('GET'),
    post: record('POST'),
    patch: record('PATCH'),
    put: record('PUT'),
    delete: record('DELETE'),
    use() {},
  };
}

function setup(extraDeps = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db) };
  const emitted = [];
  const app = createMockApp();
  registerSessionsRoutes(app, {
    auth: (_req, _res, next) => next(),
    io: { emit(event, payload) { emitted.push([event, payload]); } },
    db,
    stmts,
    runtimeState: {},
    config: {},
    parseAttachments: (raw) => {
      try { return raw ? JSON.parse(raw) : []; } catch { return []; }
    },
    hydrateAttachment: (v) => v,
    relayActivityForResponse: () => [],
    relayThoughtsForResponse: () => [],
    buildContextResponseText: () => '',
    readContextFromSessionEvents: () => [],
    inFlightStateForConversation: () => null,
    createCompactedConversation: () => null,
    collectOrphanedUploadsFromConversation: () => [],
    deleteOrphanedUploads: () => ({ deletedCount: 0 }),
    queueCounts: () => ({ pending: 0, processing: 0 }),
    getModelCatalogState: () => ({}),
    updateModelCatalog: () => ({}),
    listModelVariantRows: () => [],
    refreshModelVariantCatalogFromCli: async () => ({}),
    setEnabledModelVariants: () => ({}),
    SUPPORTED_REASONING_EFFORTS: ['none', 'low', 'medium', 'high'],
    buildRelayReadyBannerData: () => ({}),
    workspaceRootPayload: () => ({ recentWorkspaceRoots: [] }),
    setWorkspaceRoot: () => ({ changed: false }),
    setDefaultSessionWorkspaceRootPath: () => ({ changed: false }),
    resolveConversationWorkspaceState: () => null,
    updateConversationConfiguredWorkspaceRoot: () => ({ ok: true }),
    learnConversationWorkspaceRoot: () => ({ ok: true }),
    consumePendingSessionCwd: () => null,
    getPendingSessionCwd: () => null,
    workspaceRootAllowList: [],
    processingTimeoutMs: 0,
    localhostOnly: false,
    listenHost: '127.0.0.1',
    ensureSessionId: () => true,
    markCliOffline: () => {},
    fetchUsageSummary: () => {},
    readSessionTranscriptMessages: () => [],
    ensureRuntimeSessionBinding: () => ({ ok: true }),
    bootstrapRuntimeSessionBindings: () => ({ ok: true }),
    configuredConversationSessionMode: 'conversation-bound',
    SUPPORTED_RELAY_MODES: ['agent', 'plan'],
    DEFAULT_RELAY_MODE: 'agent',
    SUPPORTED_CONVERSATION_SESSION_MODES: ['conversation-bound'],
    DEFAULT_CONVERSATION_SESSION_MODE: 'conversation-bound',
    DEFAULT_MODEL: 'gpt-5.4-mini',
    remotePath: '',
    resolveSessionStateRoot: () => null,
    sessionWorkerRegistry: createSessionWorkerRegistry(),
    sessionHistoryRefreshService: {
      evaluateRefreshIdleState: () => ({ idle: true }),
      replaceRetrievableHistory: () => {},
    },
    sdkSessionImportService: null,
    statusEventService: { recordSharedAccess: () => ({ event: null }) },
    ...extraDeps,
  });

  const call = async (routeKey, { params = {}, body = {}, query = {} } = {}) => {
    const handler = app.routes.get(routeKey);
    assert.ok(handler, `${routeKey} should be registered`);
    const captured = { status: 200, body: null };
    const res = {
      setHeader() {},
      status(code) { captured.status = code; return res; },
      json(payload) { captured.body = payload; return res; },
    };
    await handler({ body, headers: {}, query, params, socket: {}, protocol: 'http', get: () => 'relay.example.test' }, res);
    return captured;
  };

  const insertConversation = (id, { title = 'Search test', status = 'active', archived = false } = {}) => {
    db.prepare(`
      INSERT INTO conversations (id, title, created_at, status, archived, updated_at)
      VALUES (?, ?, '2026-10-05T09:00:00.000Z', ?, ?, '2026-10-05T09:00:00.000Z')
    `).run(id, title, status, archived ? 1 : 0);
  };
  const insertMessage = (conversationId, id, role, text, timestamp, extra = {}) => {
    db.prepare(`
      INSERT INTO messages (id, conversation_id, role, text, attachments, hidden_from_shares, timestamp)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, conversationId, role, text, extra.attachments || null, extra.hidden ? 1 : 0, timestamp);
  };
  const search = async (q, query = {}) => call('GET /api/search/messages', { query: { q, ...query } });
  const ids = (response) => response.body.results.map((item) => item.messageId).sort();

  return { db, call, search, ids, insertConversation, insertMessage };
}

function seed(fx) {
  fx.insertConversation('conv-a', { title: 'Translations' });
  fx.insertConversation('conv-b', { title: 'Other chat' });
  fx.insertConversation('conv-old', { title: 'Archived chat', archived: true });
  fx.insertConversation('conv-gone', { title: 'Deleted chat', status: 'deleted' });
  const at = (n) => `2026-10-05T10:${String(n).padStart(2, '0')}:00.000Z`;
  fx.insertMessage('conv-a', 'a-phrase', 'user', 'Set the target language to German.', at(1));
  fx.insertMessage('conv-a', 'a-apart', 'assistant', 'The language of the target files stays English.', at(2));
  fx.insertMessage('conv-a', 'a-meta', 'assistant', 'A metalanguage describes another language-free thing.', at(3));
  fx.insertMessage('conv-a', 'a-umlaut', 'user', 'Das ist SCHÖN und über alles.', at(4));
  fx.insertMessage('conv-a', 'a-punct', 'assistant', 'Target, language: both named.', at(5));
  fx.insertMessage('conv-b', 'b-phrase', 'user', 'Another target language question.', at(6));
  fx.insertMessage('conv-b', 'b-plain', 'user', 'schon gut, uber cool', at(7));
  fx.insertMessage('conv-old', 'old-phrase', 'user', 'Old target language notes.', at(8));
  fx.insertMessage('conv-gone', 'gone-phrase', 'user', 'Deleted target language notes.', at(9));
}

test('several words: every word must occur, anywhere in the message', async () => {
  const fx = setup();
  seed(fx);
  const response = await fx.search('target language');
  assert.equal(response.status, 200);
  assert.deepEqual(fx.ids(response), ['a-apart', 'a-phrase', 'a-punct', 'b-phrase', 'old-phrase']);
  assert.deepEqual(fx.ids(await fx.search('target German')), ['a-phrase']);
  assert.equal(response.body.pageInfo.total, 5);
});

test('"quotes" find the words next to each other, in order; punctuation between them does not count', async () => {
  const fx = setup();
  seed(fx);
  assert.deepEqual(fx.ids(await fx.search('"target language"')), ['a-phrase', 'a-punct', 'b-phrase', 'old-phrase']);
  assert.deepEqual(fx.ids(await fx.search('"language target"')), []);
  assert.deepEqual(fx.ids(await fx.search('German "target language"')), ['a-phrase']);
});

test('a closed phrase holds whole words; one still open matches its last word as a word start', async () => {
  const fx = setup();
  seed(fx);
  assert.deepEqual(fx.ids(await fx.search('"target lang"')), []);
  assert.deepEqual(fx.ids(await fx.search('"target lang')), ['a-phrase', 'a-punct', 'b-phrase', 'old-phrase']);
});

test('a word matches the start of a word, not the inside of one', async () => {
  const fx = setup();
  seed(fx);
  assert.deepEqual(fx.ids(await fx.search('metalang')), ['a-meta']);
  assert.deepEqual(fx.ids(await fx.search('guage')), []);
  // "language-free" is two words to the index; "language" alone is not inside "metalanguage".
  assert.deepEqual(fx.ids(await fx.search('languag free')), ['a-meta']);
});

test('case, umlauts and accents do not matter', async () => {
  const fx = setup();
  seed(fx);
  assert.deepEqual(fx.ids(await fx.search('schön')), ['a-umlaut', 'b-plain']);
  assert.deepEqual(fx.ids(await fx.search('SCHON')), ['a-umlaut', 'b-plain']);
  assert.deepEqual(fx.ids(await fx.search('"Über alles"')), ['a-umlaut']);
  assert.deepEqual(fx.ids(await fx.search('Uber')), ['a-umlaut', 'b-plain']);
});

test('OR and other FTS5 syntax are plain words', async () => {
  const fx = setup();
  seed(fx);
  assert.deepEqual(fx.ids(await fx.search('German OR English')), []);
  assert.deepEqual(fx.ids(await fx.search('target NOT German')), []);
  assert.deepEqual(fx.ids(await fx.search('NEAR(target language)')), []);
});

test('the hit is marked in the snippet, a phrase as one mark', async () => {
  const fx = setup();
  seed(fx);
  const response = await fx.search('"target language" German');
  assert.equal(response.body.results.length, 1);
  assert.match(response.body.results[0].snippet, /<mark>target language<\/mark> to <mark>German<\/mark>/);
});

test('conversationId keeps the search to that conversation; without it the whole relay, archived chats too', async () => {
  const fx = setup();
  seed(fx);
  const whole = await fx.search('"target language"');
  assert.equal(whole.body.conversationId, null);
  assert.deepEqual(whole.body.results.map((item) => item.conversationTitle).sort(), ['Archived chat', 'Other chat', 'Translations', 'Translations']);

  const one = await fx.search('"target language"', { conversationId: 'conv-a' });
  assert.equal(one.status, 200);
  assert.equal(one.body.conversationId, 'conv-a');
  assert.deepEqual(fx.ids(one), ['a-phrase', 'a-punct']);
  assert.equal(one.body.pageInfo.total, 2);
  assert.equal(one.body.results[0].conversationTitle, 'Translations');

  assert.deepEqual(fx.ids(await fx.search('target', { conversationId: 'conv-old' })), ['old-phrase']);
  assert.deepEqual(fx.ids(await fx.search('German', { conversationId: 'conv-b' })), []);
});

test('a conversation scope pages like the whole relay', async () => {
  const fx = setup();
  fx.insertConversation('conv-many');
  fx.insertConversation('conv-noise');
  for (let i = 0; i < 7; i += 1) {
    fx.insertMessage('conv-many', `m-${i}`, 'user', `release note ${i}`, `2026-10-05T10:0${i}:00.000Z`);
    fx.insertMessage('conv-noise', `n-${i}`, 'user', `release note ${i}`, `2026-10-05T11:0${i}:00.000Z`);
  }
  const first = await fx.search('release note', { conversationId: 'conv-many', limit: '4' });
  assert.equal(first.body.pageInfo.total, 7);
  assert.equal(first.body.pageInfo.hasMore, true);
  const second = await fx.search('release note', { conversationId: 'conv-many', limit: '4', offset: String(first.body.pageInfo.nextOffset) });
  assert.equal(second.body.pageInfo.hasMore, false);
  assert.deepEqual([...fx.ids(first), ...fx.ids(second)].sort(), Array.from({ length: 7 }, (_, i) => `m-${i}`));
});

test('every search statement runs the MATCH once, and a page reads message rows only after ranking', () => {
  // Given a rowid list, FTS5 would evaluate a common word's whole doclist
  // again for every rowid of it (INDEX 0:=M0).
  const { db } = setup();
  const stmts = createMessageRepository(db);
  const plan = (name, ...params) => db.prepare(`EXPLAIN QUERY PLAN ${stmts[name].source}`).all(...params).map((row) => row.detail);
  const plans = {
    searchMessagesCount: plan('searchMessagesCount', '"the"*'),
    searchMessagesPage: plan('searchMessagesPage', '"the"*', 40, 0),
    searchConversationMessagesCount: plan('searchConversationMessagesCount', '"the"*', 'conv-a'),
    searchConversationMessagesPage: plan('searchConversationMessagesPage', '"the"*', 'conv-a', 40, 0),
    searchMessageSnippets: plan('searchMessageSnippets', '"the"*', '[1,2]'),
  };
  for (const [name, details] of Object.entries(plans)) {
    const fts = details.filter((detail) => detail.startsWith('SCAN fts VIRTUAL TABLE'));
    assert.equal(fts.length, 1, name);
    assert.match(fts[0], /INDEX 0:M0$/, name);
  }
  for (const name of ['searchMessagesPage', 'searchConversationMessagesPage']) {
    assert.ok(plans[name].some((detail) => /^(CO-ROUTINE|MATERIALIZE) ranked$/.test(detail)), `${name}: ${plans[name].join(' / ')}`);
  }
});

test('a common word across the whole relay answers within the time limit; deleted chats do not count', { timeout: 20000 }, async () => {
  const fx = setup();
  fx.insertConversation('conv-one');
  fx.insertConversation('conv-two', { archived: true });
  fx.insertConversation('conv-gone', { status: 'deleted' });
  // Long messages full of hits: a snippet per hit costs far more than a rank.
  const filler = 'and then the theme of them there with these other words '.repeat(20);
  const insert = fx.db.transaction(() => {
    for (let i = 0; i < 10000; i += 1) {
      const conversationId = i % 10 === 0 ? 'conv-gone' : (i % 2 ? 'conv-one' : 'conv-two');
      const at = new Date(Date.UTC(2026, 9, 5, 10) + i * 1000).toISOString();
      fx.insertMessage(conversationId, `m-${i}`, 'user', `${filler} ${i} ${filler}`, at);
    }
  });
  insert();
  // The query runs synchronously, so the test's own timeout cannot stop it:
  // the time is checked as well. About 0.3 s here; ranking, joining and
  // marking every hit before the page was cut took 10 s.
  const started = Date.now();
  const response = await fx.search('the', { limit: '40' });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3000, `search took ${elapsed} ms`);
  assert.equal(response.status, 200);
  assert.equal(response.body.pageInfo.total, 9000);
  assert.equal(response.body.results.length, 40);
  assert.ok(response.body.results.every((item) => item.conversationId !== 'conv-gone'));
  assert.match(response.body.results[0].snippet, /<mark>the<\/mark>/);
});

test('a common word in a long conversation answers within the time limit', { timeout: 20000 }, async () => {
  const fx = setup();
  fx.insertConversation('conv-long');
  fx.insertConversation('conv-other');
  const filler = 'and then the theme of them there with these other words '.repeat(20);
  const insert = fx.db.transaction(() => {
    for (let i = 0; i < 6000; i += 1) {
      const at = new Date(Date.UTC(2026, 9, 5, 10) + i * 1000).toISOString();
      fx.insertMessage(i % 3 ? 'conv-long' : 'conv-other', `m-${i}`, 'user', `${filler} ${i}`, at);
    }
  });
  insert();
  // The query runs synchronously, so the test's own timeout cannot stop it:
  // the time is checked as well. Running the MATCH once per message of the
  // chat, or marking every hit before the page was cut, took seconds.
  const started = Date.now();
  const response = await fx.search('the', { conversationId: 'conv-long', limit: '40' });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3000, `search took ${elapsed} ms`);
  assert.equal(response.status, 200);
  assert.equal(response.body.pageInfo.total, 4000);
  assert.equal(response.body.results.length, 40);
  assert.ok(response.body.results.every((item) => item.conversationId === 'conv-long'));
  assert.match(response.body.results[0].snippet, /<mark>the<\/mark>/);
});

test('an unknown or deleted conversation is not found; a query with no word is refused', async () => {
  const fx = setup();
  seed(fx);
  assert.equal((await fx.search('target', { conversationId: 'conv-nope' })).status, 404);
  assert.equal((await fx.search('target', { conversationId: 'conv-gone' })).status, 404);
  const empty = await fx.search('-- ""');
  assert.equal(empty.status, 400);
  assert.equal(empty.body.error, 'Search query is empty');
  assert.equal((await fx.search('a')).status, 400);
});

test('with a search service the route asks it and answers alike; its timeout or lost worker is a 503 with the reason', async () => {
  const calls = [];
  let answer = null;
  const messageSearch = {
    async search(params) {
      calls.push(params);
      if (answer) throw answer;
      return { total: 41, results: [{ conversationId: 'conv-a', conversationTitle: 'Translations', messageId: 'm-1', role: 'user', timestamp: null, score: -1.5, snippet: 'a <mark>hit</mark>' }] };
    },
  };
  const fx = setup({ messageSearch });
  seed(fx);
  const found = await fx.search('target "exact words"', { conversationId: 'conv-a', limit: '1', offset: '3' });
  assert.equal(found.status, 200);
  assert.deepEqual(calls, [{ matchQuery: '"target"* AND "exact words"', conversationId: 'conv-a', limit: 1, offset: 3 }]);
  assert.deepEqual(found.body, {
    query: 'target "exact words"',
    conversationId: 'conv-a',
    results: [{ conversationId: 'conv-a', conversationTitle: 'Translations', messageId: 'm-1', role: 'user', timestamp: null, score: -1.5, snippet: 'a <mark>hit</mark>' }],
    pageInfo: { limit: 1, offset: 3, total: 41, hasMore: true, nextOffset: 4 },
  });

  answer = new MessageSearchError('SEARCH_TIMEOUT', 'Search took longer than 20 s and was stopped. Try more specific words.');
  const slow = await fx.search('target');
  assert.equal(slow.status, 503);
  assert.deepEqual(slow.body, { error: 'Search took longer than 20 s and was stopped. Try more specific words.' });

  answer = new MessageSearchError('SEARCH_WORKER_FAILED', 'Search stopped unexpectedly. Try again.');
  assert.deepEqual(await fx.search('target'), { status: 503, body: { error: 'Search stopped unexpectedly. Try again.' } });

  // Any other error is the route's own failure, as before.
  answer = new Error('SQLITE_ERROR: fts5: syntax error');
  await assert.rejects(fx.search('target'), /fts5: syntax error/);
});
