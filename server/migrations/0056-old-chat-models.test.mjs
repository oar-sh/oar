import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import {
  OLD_CHAT_MODELS_SETTING_KEY,
  OLD_DEFAULT_MODEL_KEYS,
  migrateOldChatModels,
  oldChatModelsLogLine,
} from './0056-old-chat-models.mjs';
import { applySchema } from '../db-schema.mjs';

const NOW = Date.parse('2026-12-15T13:00:00.000Z');
const STAMP = '2026-12-01T10:00:00.000Z';

function boot() {
  const db = new Database(':memory:');
  applySchema(db);
  return db;
}

const putSetting = (db, key, value) => db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`).run(key, value, STAMP);

function chat(db, id, { provider = null, preferredModel = null, runtimeModel = null, providerModel = null, archived = 0, status = 'active' } = {}) {
  db.prepare(`INSERT INTO conversations (id, title, preferred_model, archived, status, created_at, updated_at) VALUES (?, 'Old chat', ?, ?, ?, ?, ?)`)
    .run(id, preferredModel, archived, status, STAMP, STAMP);
  if (!provider) return;
  db.prepare(`
    INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, runtime_key, model, provider_type, provider_model, created_at, last_used_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(`rs-${id}`, id, `sid-${id}`, `rs-${id}`, runtimeModel, provider, providerModel, STAMP, STAMP);
}

const modelOf = (db, id) => db.prepare(`SELECT preferred_model FROM conversations WHERE id = ?`).get(id).preferred_model;
const allModels = (db) => db.prepare(`SELECT id, preferred_model FROM conversations ORDER BY id`).all();

test('a live chat with no model gets its provider\'s old stored default; archived, deleted and chats with a model are untouched', () => {
  const db = boot();
  putSetting(db, 'claude_model', 'claude-sonnet-5');
  putSetting(db, 'openai_model', ' gpt-5.2 ');
  putSetting(db, 'claude_cloud_default_model', 'claude-opus-5[1m]');
  chat(db, 'live-claude', { provider: 'claude' });
  chat(db, 'live-blank', { provider: 'openai', preferredModel: '  ', runtimeModel: '', providerModel: ' ' });
  chat(db, 'live-cloud', { provider: 'claude-cloud' });
  chat(db, 'archived-claude', { provider: 'claude', archived: 1 });
  chat(db, 'deleted-claude', { provider: 'claude', status: 'deleted' });
  chat(db, 'own-preferred', { provider: 'claude', preferredModel: 'claude-haiku-5' });
  chat(db, 'own-runtime', { provider: 'claude', runtimeModel: 'claude-opus-5' });
  chat(db, 'own-provider-model', { provider: 'openai', providerModel: 'gpt-5.4' });

  const result = migrateOldChatModels(db, { now: NOW });
  assert.deepEqual(result, { applied: true, reason: 'stamped', stamped: { claude: 1, openai: 1, 'claude-cloud': 1 }, unstamped: {} });
  assert.equal(modelOf(db, 'live-claude'), 'claude-sonnet-5');
  assert.equal(modelOf(db, 'live-blank'), 'gpt-5.2', 'blank counts as none; the stored value is trimmed');
  assert.equal(modelOf(db, 'live-cloud'), 'claude-opus-5', 'Claude Cloud\'s tier suffix goes, as its settings read it');
  assert.equal(modelOf(db, 'archived-claude'), null);
  assert.equal(modelOf(db, 'deleted-claude'), null);
  assert.equal(modelOf(db, 'own-preferred'), 'claude-haiku-5');
  assert.equal(modelOf(db, 'own-runtime'), null, 'a runtime model is the chat\'s model: nothing is stamped over it');
  assert.equal(modelOf(db, 'own-provider-model'), null);
});

test('Copilot chats are left as they are and counted; a chat with no runtime session is Copilot\'s', () => {
  const db = boot();
  putSetting(db, 'grok_model', 'grok-5');
  chat(db, 'copilot-bare');
  chat(db, 'copilot-session', { provider: 'github' });
  chat(db, 'grok-set', { provider: 'grok' });

  const result = migrateOldChatModels(db, { now: NOW });
  assert.deepEqual(result.stamped, { grok: 1 });
  assert.deepEqual(result.unstamped, { github: 2 });
  assert.deepEqual(allModels(db), [
    { id: 'copilot-bare', preferred_model: null },
    { id: 'copilot-session', preferred_model: null },
    { id: 'grok-set', preferred_model: 'grok-5' },
  ]);
  assert.equal(
    oldChatModelsLogLine(result),
    '[models] migration 0056: old live chats with no model given their provider\'s former default: stamped grok 1; left without (no former default) github 2',
  );
});

test('with no stored default each provider\'s chats get its built-in default', () => {
  const db = boot();
  for (const provider of ['claude', 'claude-api', 'claude-cloud', 'cursor', 'deepseek', 'grok', 'openai']) chat(db, provider, { provider });
  putSetting(db, 'deepseek_model', '   ');

  const result = migrateOldChatModels(db, { now: NOW });
  assert.deepEqual(result.unstamped, {});
  assert.deepEqual(Object.fromEntries(allModels(db).map((row) => [row.id, row.preferred_model])), {
    claude: 'claude-sonnet-5',
    'claude-api': 'claude-sonnet-5',
    'claude-cloud': 'claude-sonnet-5-5',
    cursor: 'composer-2.5',
    deepseek: 'deepseek-flash',
    grok: 'grok-4.5',
    openai: 'gpt-4o',
  });
});

test('a stored default that fails its provider\'s check gives way to the built-in default', () => {
  const db = boot();
  putSetting(db, 'claude_model', 'claude sonnet');
  putSetting(db, 'claude_cloud_default_model', '[1m]');
  putSetting(db, 'cursor_model', 'composer/2.5;');
  putSetting(db, 'deepseek_model', 'gpt-5.4');
  putSetting(db, 'grok_model', 'grok 4.5');
  putSetting(db, 'openai_model', `gpt-${'x'.repeat(130)}`);
  for (const provider of ['claude', 'claude-cloud', 'cursor', 'deepseek', 'grok', 'openai']) chat(db, provider, { provider });

  migrateOldChatModels(db, { now: NOW });
  assert.deepEqual(Object.fromEntries(allModels(db).map((row) => [row.id, row.preferred_model])), {
    claude: 'claude-sonnet-5',
    'claude-cloud': 'claude-sonnet-5-5',
    cursor: 'composer-2.5',
    deepseek: 'deepseek-flash',
    grok: 'grok-4.5',
    openai: 'gpt-4o',
  });
});

test('the Claude API\'s default is worked out as its settings did: carried model, else Claude\'s, when offered, else the first Sonnet', () => {
  const run = (settings) => {
    const db = boot();
    for (const [key, value] of Object.entries(settings)) putSetting(db, key, value);
    chat(db, 'api', { provider: 'claude-api' });
    migrateOldChatModels(db, { now: NOW });
    return modelOf(db, 'api');
  };
  const discovered = JSON.stringify([
    { id: 'claude-opus-5-5', contextWindow: 1_000_000 },
    'claude-haiku-5-5',
    { id: 'claude-sonnet-5-5', contextWindow: 200_000 },
  ]);
  assert.equal(run({ claude_api_model: 'gpt-5.4', claude_api_models: discovered }), 'claude-sonnet-5-5', 'a stored id that is not Claude\'s fails the check');
  assert.equal(run({ claude_api_models: discovered, claude_model: 'claude-haiku-5-5' }), 'claude-haiku-5-5');
  assert.equal(run({ claude_api_models: discovered, claude_model: 'claude-haiku-5-5', claude_api_carried_model: 'claude-opus-5-5[1m]' }), 'claude-opus-5-5[1m]');
  assert.equal(run({ claude_api_models: discovered, claude_api_carried_model: 'claude-opus-4' }), 'claude-sonnet-5-5', 'a carried model the API does not offer is passed by');
  assert.equal(run({ claude_model: 'claude-opus-5', claude_models: '["claude-opus-5","claude-haiku-4-5"]' }), 'claude-opus-5', 'with nothing discovered it offers Claude\'s models');
  assert.equal(run({ claude_api_model: ' claude-opus-5-5 ', claude_api_models: discovered }), 'claude-opus-5-5');
});

test('it runs once: a second run, and the next boot, change nothing, even with new chats or a changed key', () => {
  const db = boot();
  putSetting(db, 'claude_api_model', 'claude-opus-5-5');
  chat(db, 'api-1', { provider: 'claude-api' });
  chat(db, 'copilot-1');
  assert.equal(migrateOldChatModels(db, { now: NOW }).applied, true);
  const marker = db.prepare(`SELECT value FROM app_settings WHERE key = ?`).get(OLD_CHAT_MODELS_SETTING_KEY);
  assert.equal(marker.value, new Date(NOW).toISOString());
  const before = allModels(db);

  db.prepare(`UPDATE app_settings SET value = 'claude-haiku-5-5' WHERE key = 'claude_api_model'`).run();
  chat(db, 'api-2', { provider: 'claude-api' });
  assert.deepEqual(migrateOldChatModels(db, { now: NOW + 1000 }), { applied: false, reason: 'done', stamped: {}, unstamped: {} });
  applySchema(db);
  assert.deepEqual(allModels(db), [before[0], { id: 'api-2', preferred_model: null }, before[1]]);
  assert.equal(modelOf(db, 'copilot-1'), null);
  assert.equal(modelOf(db, 'api-1'), 'claude-opus-5-5');
});

test('a database with no chat lacking a model writes nothing, not even its mark', () => {
  const db = boot();
  putSetting(db, 'claude_model', 'claude-sonnet-5');
  chat(db, 'has-model', { provider: 'claude', preferredModel: 'claude-haiku-5' });
  chat(db, 'archived', { provider: 'claude', archived: 1 });
  assert.deepEqual(migrateOldChatModels(db, { now: NOW }), { applied: false, reason: 'none', stamped: {}, unstamped: {} });
  assert.equal(db.prepare(`SELECT 1 FROM app_settings WHERE key = ?`).get(OLD_CHAT_MODELS_SETTING_KEY), undefined);
  assert.equal(modelOf(db, 'archived'), null);
});

test('the old keys: one per provider that stored a default; Copilot stored none', () => {
  assert.deepEqual(OLD_DEFAULT_MODEL_KEYS, {
    claude: 'claude_model',
    'claude-api': 'claude_api_model',
    'claude-cloud': 'claude_cloud_default_model',
    cursor: 'cursor_model',
    deepseek: 'deepseek_model',
    grok: 'grok_model',
    openai: 'openai_model',
  });
  assert.equal(OLD_DEFAULT_MODEL_KEYS.github, undefined);
});

test('without app_settings it fails, and the boot goes on (applySchema logs it)', () => {
  const db = new Database(':memory:');
  assert.throws(() => migrateOldChatModels(db), /app_settings is missing/);
});
