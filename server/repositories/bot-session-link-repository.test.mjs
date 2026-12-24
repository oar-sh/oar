import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createBotRepository } from './bot-repository.mjs';
import { createBotSessionLinkRepository } from './bot-session-link-repository.mjs';

const NOW = '2026-12-11T10:00:00.000Z';

function setup() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applySchema(db);
  const bots = createBotRepository(db);
  let tick = 0;
  // One millisecond apart, so "oldest first" is the order of the calls.
  const links = createBotSessionLinkRepository(db, { now: () => new Date(Date.parse(NOW) + (tick += 1)) });
  const conversation = (id, { archived = false } = {}) => db.prepare(
    `INSERT INTO conversations (id, title, sdk_session_id, status, created_at, updated_at, archived) VALUES (?, ?, ?, 'active', ?, ?, ?)`,
  ).run(id, `Chat ${id}`, id, NOW, NOW, archived ? 1 : 0);
  bots.insert({ id: 'bot_a', name: 'A', username: 'a_test_bot' });
  bots.insert({ id: 'bot_b', name: 'B', username: 'b_test_bot' });
  for (const id of ['conv-1', 'conv-2', 'conv-3']) conversation(id);
  conversation('conv-old', { archived: true });
  return { db, bots, links };
}

const defaults = (list) => list.filter((link) => link.isDefault).map((link) => link.conversationId);
const ids = (list) => list.map((link) => link.conversationId);

test('the first link is the default; later links are not; a link twice is one link', () => {
  const { links } = setup();
  assert.equal(links.available(), true);
  assert.deepEqual(links.listForBot('bot_a'), []);
  assert.deepEqual(defaults(links.link('bot_a', 'conv-1')), ['conv-1']);
  const list = links.link('bot_a', 'conv-2');
  assert.deepEqual(ids(list), ['conv-1', 'conv-2']);
  assert.deepEqual(defaults(list), ['conv-1']);
  assert.deepEqual(ids(links.link('bot_a', 'conv-2')), ['conv-1', 'conv-2']);
  assert.match(list[0].createdAt, /^2026-12-11T10:00:00\.\d{3}Z$/);
  // Each bot has its own default.
  assert.deepEqual(defaults(links.link('bot_b', 'conv-2')), ['conv-2']);
  assert.deepEqual(defaults(links.listForBot('bot_a')), ['conv-1']);
});

test('setDefault moves the default; a conversation that is not linked is refused', () => {
  const { links } = setup();
  links.link('bot_a', 'conv-1');
  links.link('bot_a', 'conv-2');
  assert.equal(links.setDefault('bot_a', 'conv-2'), true);
  assert.deepEqual(defaults(links.listForBot('bot_a')), ['conv-2']);
  assert.equal(links.setDefault('bot_a', 'conv-3'), false);
  assert.deepEqual(defaults(links.listForBot('bot_a')), ['conv-2']);
  assert.equal(links.setDefault('bot_b', 'conv-1'), false);
});

test('unlinking the default hands it to the oldest link left; the last unlink leaves none', () => {
  const { links } = setup();
  links.link('bot_a', 'conv-1');
  links.link('bot_a', 'conv-2');
  links.link('bot_a', 'conv-3');
  links.setDefault('bot_a', 'conv-3');
  assert.deepEqual(defaults(links.unlink('bot_a', 'conv-3')), ['conv-1']);
  // Unlinking one that is not the default leaves the default alone.
  assert.deepEqual(defaults(links.unlink('bot_a', 'conv-2')), ['conv-1']);
  assert.deepEqual(links.unlink('bot_a', 'conv-1'), []);
  assert.deepEqual(links.unlink('bot_a', 'conv-1'), [], 'idempotent');
});

test('a link goes with its conversation and with its bot', () => {
  const { db, bots, links } = setup();
  links.link('bot_a', 'conv-1');
  links.link('bot_a', 'conv-2');
  links.link('bot_b', 'conv-1');
  db.prepare('DELETE FROM conversations WHERE id = ?').run('conv-2');
  assert.deepEqual(ids(links.listForBot('bot_a')), ['conv-1']);
  bots.remove('bot_b');
  assert.deepEqual(links.listForBot('bot_b'), []);
});

test('an archived link stays and says so; the default passes to the oldest live link, an archived one only when none is left', () => {
  const { db, links } = setup();
  const archive = (id, value) => db.prepare('UPDATE conversations SET archived = ? WHERE id = ?').run(value ? 1 : 0, id);
  links.link('bot_a', 'conv-1');
  links.link('bot_a', 'conv-2');
  links.link('bot_a', 'conv-3');
  archive('conv-1', true);
  assert.deepEqual(links.listForBot('bot_a').map((link) => [link.conversationId, link.archived]), [['conv-1', true], ['conv-2', false], ['conv-3', false]]);
  assert.deepEqual(defaults(links.listForBot('bot_a')), ['conv-1'], 'an archived default stays the default');
  links.setDefault('bot_a', 'conv-3');
  assert.deepEqual(defaults(links.unlink('bot_a', 'conv-3')), ['conv-2'], 'conv-1 is older but archived');
  archive('conv-2', true);
  links.link('bot_a', 'conv-3');
  links.setDefault('bot_a', 'conv-3');
  assert.deepEqual(defaults(links.unlink('bot_a', 'conv-3')), ['conv-1'], 'all archived: the oldest');
  archive('conv-1', false);
  assert.equal(links.listForBot('bot_a')[0].archived, false);
});

test('conversation(): the id and whether it is archived, or null', () => {
  const { links } = setup();
  assert.deepEqual(links.conversation('conv-1'), { id: 'conv-1', archived: false });
  assert.deepEqual(links.conversation('conv-old'), { id: 'conv-old', archived: true });
  assert.equal(links.conversation('nope'), null);
});

test('without the bots tables: no links to read, and a write says so', () => {
  const db = new Database(':memory:');
  const links = createBotSessionLinkRepository(db);
  assert.equal(links.available(), false);
  assert.deepEqual(links.listForBot('bot_a'), []);
  assert.throws(() => links.link('bot_a', 'conv-1'), /migration 0054/);
  assert.throws(() => links.setDefault('bot_a', 'conv-1'), /migration 0054/);
  assert.equal(links.carryToCompacted('conv-1', 'conv-2'), 0, 'a compaction moves nothing and does not throw');
});

test('a compaction moves every link to the successor, in its place, a default with it; none is left on the source, none doubled', () => {
  const { db, links } = setup();
  links.link('bot_a', 'conv-1');
  links.link('bot_a', 'conv-2');
  links.link('bot_b', 'conv-3');
  links.link('bot_b', 'conv-1');
  links.link('bot_b', 'conv-2');
  const placeBefore = links.listForBot('bot_a').find((link) => link.conversationId === 'conv-1').createdAt;
  // The successor: bot_b has it already, bot_a does not.
  db.prepare(`INSERT INTO conversations (id, title, sdk_session_id, status, created_at, updated_at) VALUES ('conv-next', 'Next', 'conv-next', 'active', ?, ?)`).run(NOW, NOW);
  links.link('bot_b', 'conv-next');
  db.prepare(`UPDATE conversations SET archived = 1, compacted_into = 'conv-next' WHERE id = 'conv-1'`).run();

  assert.equal(links.carryToCompacted('conv-1', 'conv-next'), 2);
  const a = links.listForBot('bot_a');
  assert.deepEqual(ids(a), ['conv-next', 'conv-2'], 'in the source\'s place');
  assert.deepEqual(defaults(a), ['conv-next'], 'the default goes along');
  assert.equal(a[0].createdAt, placeBefore);
  const b = links.listForBot('bot_b');
  assert.deepEqual(ids(b), ['conv-3', 'conv-2', 'conv-next'], 'a link the successor had already is not doubled');
  assert.deepEqual(defaults(b), ['conv-3'], 'a default elsewhere stays');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM bot_session_links WHERE conversation_id = 'conv-1'`).get().n, 0, 'nothing left on the source');
  assert.equal(links.carryToCompacted('conv-1', 'conv-next'), 0, 'twice is a no-op');
});

test('a compaction of a default the successor was linked to already: the successor becomes the default', () => {
  const { db, links } = setup();
  links.link('bot_a', 'conv-1');
  links.link('bot_a', 'conv-2');
  assert.equal(links.carryToCompacted('conv-1', 'conv-2'), 1);
  assert.deepEqual(ids(links.listForBot('bot_a')), ['conv-2']);
  assert.deepEqual(defaults(links.listForBot('bot_a')), ['conv-2']);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM bot_session_links WHERE is_default = 1`).get().n, 1);
});

test('a link starts in mode all; setMode takes all or agent on a linked session only; a compaction keeps it', () => {
  const { links } = setup();
  links.link('bot_a', 'conv-1');
  assert.equal(links.listForBot('bot_a')[0].mode, 'all');
  assert.equal(links.setMode('bot_a', 'conv-1', 'agent'), true);
  assert.equal(links.listForBot('bot_a')[0].mode, 'agent');
  assert.equal(links.setMode('bot_a', 'conv-1', 'some'), false);
  assert.equal(links.setMode('bot_a', 'conv-2', 'agent'), false);
  assert.equal(links.listForBot('bot_a')[0].mode, 'agent');
  assert.equal(links.carryToCompacted('conv-1', 'conv-2'), 1);
  assert.deepEqual(links.listForBot('bot_a').map(({ conversationId, mode }) => ({ conversationId, mode })), [{ conversationId: 'conv-2', mode: 'agent' }]);
});
