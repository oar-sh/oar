import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createBotRepository } from '../repositories/bot-repository.mjs';
import { createBotSessionLinkRepository } from '../repositories/bot-session-link-repository.mjs';
import { createTelegramBotService } from '../services/telegram-bot-service.mjs';
import { registerBotRoutes } from './bot-routes.mjs';

// The owner routes over a loopback socket, behind a stand-in `auth`; the
// Telegram calls go to a fake fetch (no network).
const TOKEN = '123456:TEST-not-a-real-token';
const SECRET = TOKEN.slice(TOKEN.indexOf(':') + 1);

async function startApp({
  getMe = { status: 200, json: { ok: true, result: { id: 123456, is_bot: true, username: 'home_test_bot' } } },
  getUpdates = { status: 200, json: { ok: true, result: [] } },
} = {}) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applySchema(db);
  const tokens = new Map();
  const secrets = {
    botToken: (id) => tokens.get(id) || '',
    setBotToken: (id, token) => tokens.set(id, token),
    deleteBotToken: (id) => tokens.delete(id),
    botTokenIds: () => [...tokens.keys()],
  };
  const fetchImpl = async (url) => {
    const method = String(url).split('/').pop();
    const answer = method === 'getMe' ? getMe : method === 'getUpdates' ? getUpdates : { status: 200, json: { ok: true, result: [] } };
    return { ok: answer.status < 300, status: answer.status, text: async () => JSON.stringify(answer.json) };
  };
  const botService = createTelegramBotService({ repository: createBotRepository(db), links: createBotSessionLinkRepository(db), secrets, fetchImpl, logger: { log() {}, warn() {} } });
  const app = express();
  app.use(express.json());
  const authed = [];
  const auth = (req, _res, next) => { authed.push(`${req.method} ${req.path}`); next(); };
  registerBotRoutes(app, { auth, botService });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port, db, tokens, authed, botService,
    close: () => { botService.stop(); return new Promise((resolve) => server.close(resolve)); },
  };
}

function request(port, method, path, body = null) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path,
      headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {},
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

test('add, list, start code, unlink and delete, all behind auth and never with the token', async () => {
  const app = await startApp();
  try {
    const answers = [];
    const call = async (...args) => { const answer = await request(app.port, ...args); answers.push(answer.text); return answer; };

    assert.deepEqual((await call('GET', '/api/bots')).body, { bots: [] });
    const added = await call('POST', '/api/bots', { name: 'Home', token: TOKEN });
    assert.equal(added.status, 201);
    const id = added.body.bot.id;
    assert.equal(added.body.bot.username, 'home_test_bot');
    assert.equal(added.body.bot.chatLinked, false);
    assert.equal(app.tokens.get(id), TOKEN);

    const listed = await call('GET', '/api/bots');
    assert.deepEqual(listed.body.bots.map((bot) => bot.id), [id]);

    const code = await call('POST', `/api/bots/${id}/link-code`);
    assert.equal(code.status, 200);
    assert.match(code.body.code, /^[A-HJ-NP-Z2-9]{8}$/);
    assert.equal(code.body.link, `https://t.me/home_test_bot?start=${code.body.code}`);
    assert.ok(Date.parse(code.body.expiresAt) > Date.now());

    app.db.prepare('UPDATE bots SET chat_id = ? WHERE id = ?').run('4242', id);
    assert.equal((await call('POST', `/api/bots/${id}/link-code`)).status, 409);
    const unlinked = await call('POST', `/api/bots/${id}/unlink-chat`);
    assert.equal(unlinked.body.bot.chatLinked, false);
    assert.equal(app.db.prepare('SELECT chat_id FROM bots WHERE id = ?').get(id).chat_id, null);

    assert.equal((await call('POST', '/api/bots', { name: 'Again', token: TOKEN })).status, 409);
    assert.equal((await call('POST', '/api/bots', { name: 'Bad', token: `${TOKEN}/x` })).status, 400);
    assert.equal((await call('POST', '/api/bots', { name: 'None' })).status, 400);

    assert.deepEqual((await call('DELETE', `/api/bots/${id}`)).body, { ok: true });
    assert.equal(app.tokens.has(id), false);
    assert.equal((await call('DELETE', `/api/bots/${id}`)).status, 404);
    assert.equal((await call('POST', `/api/bots/${id}/link-code`)).status, 404);
    assert.equal((await call('POST', `/api/bots/${id}/unlink-chat`)).status, 404);

    for (const text of answers) {
      assert.equal(text.includes(SECRET), false);
      assert.equal(text.toLowerCase().includes('123456%3a'), false);
    }
    assert.ok(app.authed.length === answers.length, 'every request went through auth');
  } finally {
    await app.close();
  }
});

test('restart-poll: a stopped bot polls again with its chat kept; a token in the body is ignored and none comes back', async () => {
  const app = await startApp({ getUpdates: { status: 401, json: { ok: false, error_code: 401, description: 'Unauthorized' } } });
  try {
    app.botService.start();
    const added = await request(app.port, 'POST', '/api/bots', { name: 'Home', token: TOKEN });
    const id = added.body.bot.id;
    app.db.prepare('UPDATE bots SET chat_id = ? WHERE id = ?').run('4242', id);
    // The first poll meets the 401 and stops.
    for (let i = 0; i < 50 && app.botService.isPolling(id); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(app.botService.isPolling(id), false);
    assert.equal((await request(app.port, 'GET', '/api/bots')).body.bots[0].poll.state, 'unauthorized');

    const other = '777777:TEST-not-a-real-token-other';
    const restarted = await request(app.port, 'POST', `/api/bots/${id}/restart-poll`, { token: other });
    assert.equal(restarted.status, 200);
    assert.equal(restarted.body.bot.id, id);
    assert.equal(restarted.body.bot.chatLinked, true);
    assert.equal(app.tokens.get(id), TOKEN, 'the token is not changed');
    for (const text of [restarted.text, (await request(app.port, 'GET', '/api/bots')).text]) {
      assert.equal(text.includes(SECRET), false);
      assert.equal(text.includes('TEST-not-a-real-token-other'), false);
      assert.equal(text.toLowerCase().includes('123456%3a'), false);
    }
    const unknownId = 'bot_000000000000';
    assert.equal((await request(app.port, 'POST', `/api/bots/${unknownId}/restart-poll`)).status, 404);
    assert.ok(app.authed.includes(`POST /api/bots/${id}/restart-poll`));
  } finally {
    await app.close();
  }
});

test('POST /api/bots with the token alone: the bot is named as Telegram names it', async () => {
  const app = await startApp({ getMe: { status: 200, json: { ok: true, result: { id: 123456, is_bot: true, first_name: 'Home Bot', username: 'home_test_bot' } } } });
  try {
    const answer = await request(app.port, 'POST', '/api/bots', { token: TOKEN });
    assert.equal(answer.status, 201);
    assert.equal(answer.body.bot.name, 'Home Bot');
    assert.equal(answer.body.bot.username, 'home_test_bot');
    assert.equal(answer.text.includes(SECRET), false);
  } finally {
    await app.close();
  }
});

test('a token Telegram refuses: 400 and nothing stored; its text never comes back', async () => {
  const app = await startApp({ getMe: { status: 401, json: { ok: false, error_code: 401, description: 'Unauthorized' } } });
  try {
    const answer = await request(app.port, 'POST', '/api/bots', { name: 'Home', token: TOKEN });
    assert.equal(answer.status, 400);
    assert.equal(answer.body.code, 'BOT_TOKEN_REJECTED');
    assert.equal(answer.text.includes(SECRET), false);
    assert.equal(app.tokens.size, 0);
  } finally {
    await app.close();
  }
});

test('PATCH sets the name and flags; POST token takes the same bot\'s new token and never answers it', async () => {
  const app = await startApp();
  try {
    const answers = [];
    const call = async (...args) => { const answer = await request(app.port, ...args); answers.push(answer.text); return answer; };
    const id = (await call('POST', '/api/bots', { name: 'Home', token: TOKEN })).body.bot.id;
    assert.deepEqual((await call('GET', '/api/bots')).body.bots[0].flags, { forwardUrgent: true, forwardAllAsks: false, forwardApprovals: false, forwardErrors: false, skipWhileUiOpen: false });

    const patched = await call('PATCH', `/api/bots/${id}`, { name: 'Phone', flags: { forwardErrors: true } });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.bot.name, 'Phone');
    assert.equal(patched.body.bot.flags.forwardErrors, true);
    assert.equal((await call('PATCH', `/api/bots/${id}`, { flags: { nope: true } })).body.code, 'BOT_FLAGS_INVALID');
    // The bot's Language: a supported locale, '' for the last active device.
    const languaged = await call('PATCH', `/api/bots/${id}`, { locale: 'de' });
    assert.equal(languaged.status, 200);
    assert.equal(languaged.body.bot.locale, 'de');
    assert.equal(languaged.body.bot.flags.forwardErrors, true);
    assert.equal((await call('PATCH', `/api/bots/${id}`, { locale: 'xx' })).body.code, 'BOT_LOCALE_INVALID');
    assert.equal((await call('PATCH', `/api/bots/${id}`, { locale: '' })).body.bot.locale, '');
    const unknownId = 'bot_000000000000';
    assert.equal((await call('PATCH', `/api/bots/${unknownId}`, { name: 'x' })).status, 404);

    const rotated = '123456:TEST-not-a-real-token-rotated';
    const replaced = await call('POST', `/api/bots/${id}/token`, { token: rotated });
    assert.equal(replaced.status, 200);
    assert.equal(replaced.body.bot.id, id);
    assert.equal(app.tokens.get(id), rotated);
    const other = await call('POST', `/api/bots/${id}/token`, { token: '777777:TEST-not-a-real-token-other' });
    assert.equal(other.status, 409);
    assert.equal(other.body.code, 'BOT_TOKEN_OTHER_BOT');
    assert.equal((await call('POST', `/api/bots/${id}/token`, {})).status, 400);
    assert.equal(app.tokens.get(id), rotated);

    for (const text of answers) {
      for (const needle of [SECRET, 'TEST-not-a-real-token-rotated', 'TEST-not-a-real-token-other', '123456%3a', '123456:']) {
        assert.equal(text.toLowerCase().includes(needle.toLowerCase()), false, needle);
      }
    }
    assert.ok(app.authed.includes(`PATCH /api/bots/${id}`));
    assert.ok(app.authed.includes(`POST /api/bots/${id}/token`));
  } finally {
    await app.close();
  }
});
test('an archived session keeps its links: marked in GET, refused as the default, passed over on handover, unlinkable; unarchive lifts it', async () => {
  const app = await startApp();
  try {
    const NOW = '2026-12-11T10:00:00.000Z';
    for (const conv of ['conv-a', 'conv-b', 'conv-c']) {
      app.db.prepare(`INSERT INTO conversations (id, title, sdk_session_id, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)`)
        .run(conv, `Chat ${conv}`, conv, NOW, NOW);
    }
    const archive = (conv, value) => app.db.prepare('UPDATE conversations SET archived = ? WHERE id = ?').run(value ? 1 : 0, conv);
    const id = (await request(app.port, 'POST', '/api/bots', { name: 'Home', token: TOKEN })).body.bot.id;
    const route = (conv, tail = '') => `/api/bots/${id}/sessions/${conv}${tail}`;
    const listed = async () => (await request(app.port, 'GET', '/api/bots')).body.bots[0].sessions;
    for (const conv of ['conv-a', 'conv-b', 'conv-c']) await request(app.port, 'POST', route(conv));

    archive('conv-a', true);
    assert.deepEqual(await listed(), [
      { conversationId: 'conv-a', isDefault: true, archived: true, mode: 'all' },
      { conversationId: 'conv-b', isDefault: false, archived: false, mode: 'all' },
      { conversationId: 'conv-c', isDefault: false, archived: false, mode: 'all' },
    ], 'the link and the default stay on archive');

    archive('conv-b', true);
    const refused = await request(app.port, 'POST', route('conv-b', '/default'));
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'BOT_SESSION_ARCHIVED');
    assert.doesNotMatch(JSON.stringify(refused.body), /bot_session_links|is_default/);
    archive('conv-b', false);

    // The default unlinked: the oldest live link takes over, not the older archived one.
    assert.equal((await request(app.port, 'POST', route('conv-c', '/default'))).status, 200);
    const handed = await request(app.port, 'DELETE', route('conv-c'));
    assert.deepEqual(handed.body.bot.sessions.filter((s) => s.isDefault).map((s) => s.conversationId), ['conv-b']);

    // Unarchive: it may be the default again.
    archive('conv-a', false);
    assert.equal((await request(app.port, 'POST', route('conv-a', '/default'))).status, 200);
    // An archived link can be undone.
    archive('conv-b', true);
    const gone = await request(app.port, 'DELETE', route('conv-b'));
    assert.equal(gone.status, 200);
    assert.deepEqual(gone.body.bot.sessions, [{ conversationId: 'conv-a', isDefault: true, archived: false, mode: 'all' }]);
  } finally {
    await app.close();
  }
});
test('session links: link, default, unlink with the default handed over; 404 and 409 where they belong', async () => {
  const app = await startApp();
  try {
    const NOW = '2026-12-11T10:00:00.000Z';
    for (const [id, archived] of [['conv-1', 0], ['conv-2', 0], ['conv-old', 1]]) {
      app.db.prepare(`INSERT INTO conversations (id, title, sdk_session_id, status, created_at, updated_at, archived) VALUES (?, ?, ?, 'active', ?, ?, ?)`)
        .run(id, `Chat ${id}`, id, NOW, NOW, archived);
    }
    const id = (await request(app.port, 'POST', '/api/bots', { name: 'Home', token: TOKEN })).body.bot.id;
    const route = (conv, tail = '') => `/api/bots/${id}/sessions/${conv}${tail}`;
    const sessions = (answer) => answer.body.bot.sessions;

    const first = await request(app.port, 'POST', route('conv-1'));
    assert.equal(first.status, 200);
    assert.deepEqual(sessions(first), [{ conversationId: 'conv-1', isDefault: true, archived: false, mode: 'all' }]);
    const second = await request(app.port, 'POST', route('conv-2'));
    assert.deepEqual(sessions(second), [{ conversationId: 'conv-1', isDefault: true, archived: false, mode: 'all' }, { conversationId: 'conv-2', isDefault: false, archived: false, mode: 'all' }]);

    const moved = await request(app.port, 'POST', route('conv-2', '/default'));
    assert.equal(moved.status, 200);
    assert.deepEqual(sessions(moved).filter((s) => s.isDefault).map((s) => s.conversationId), ['conv-2']);

    // The default unlinked: the one left takes over.
    const unlinked = await request(app.port, 'DELETE', route('conv-2'));
    assert.deepEqual(sessions(unlinked), [{ conversationId: 'conv-1', isDefault: true, archived: false, mode: 'all' }]);
    assert.deepEqual((await request(app.port, 'GET', '/api/bots')).body.bots[0].sessions, [{ conversationId: 'conv-1', isDefault: true, archived: false, mode: 'all' }]);

    const notLinked = await request(app.port, 'POST', route('conv-2', '/default'));
    assert.equal(notLinked.status, 409);
    assert.equal(notLinked.body.code, 'BOT_SESSION_NOT_LINKED');

    // The link's mode: the owner's, all or agent, on a linked session only.
    const agent = await request(app.port, 'POST', route('conv-1', '/mode'), { mode: 'agent' });
    assert.equal(agent.status, 200);
    assert.deepEqual(sessions(agent), [{ conversationId: 'conv-1', isDefault: true, archived: false, mode: 'agent' }]);
    const badMode = await request(app.port, 'POST', route('conv-1', '/mode'), { mode: 'loud' });
    assert.equal(badMode.status, 400);
    assert.equal(badMode.body.code, 'BOT_LINK_MODE_INVALID');
    const modeNotLinked = await request(app.port, 'POST', route('conv-2', '/mode'), { mode: 'agent' });
    assert.equal(modeNotLinked.status, 409);
    assert.equal(modeNotLinked.body.code, 'BOT_SESSION_NOT_LINKED');
    assert.equal((await request(app.port, 'POST', route('conv-1', '/mode'), { mode: 'all' })).body.bot.sessions[0].mode, 'all');
    const archived = await request(app.port, 'POST', route('conv-old'));
    assert.equal(archived.status, 409);
    assert.equal(archived.body.code, 'BOT_SESSION_ARCHIVED');
    const noConversation = await request(app.port, 'POST', route('nope'));
    assert.equal(noConversation.status, 404);
    assert.equal(noConversation.body.code, 'CONVERSATION_NOT_FOUND');
    for (const method of ['POST', 'DELETE']) {
      const noBot = await request(app.port, method, '/api/bots/bot_000000000000/sessions/conv-1');
      assert.equal(noBot.status, 404);
      assert.equal(noBot.body.code, 'BOT_NOT_FOUND');
    }
    // platform-agnostic: URL routes, never file paths.
    assert.equal((await request(app.port, 'POST', '/api/bots/bot_000000000000/sessions/conv-1/default')).status, 404);

    // A removed bot takes its links with it.
    await request(app.port, 'DELETE', `/api/bots/${id}`);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM bot_session_links').get().n, 0);
    assert.ok(app.authed.some((line) => line.startsWith('DELETE /api/bots/') && line.includes('/sessions/')), 'the session routes go through auth');
  } finally {
    await app.close();
  }
});
