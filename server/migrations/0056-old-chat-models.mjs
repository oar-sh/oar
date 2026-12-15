'use strict';

/**
 * Migration: old live chats keep their provider's former default as their
 * own model (docs/providers.md, "A new chat always names its model").
 *
 * No provider has a default model any more: a turn runs on its chat's model,
 * and a chat with none fails with "Choose a model in ⚙" (the claim's model
 * fence, routes/messages-worker-claim-routes.mjs). Once, this gives each
 * live chat with no model at all (no `conversations.preferred_model`, no
 * `runtime_sessions.provider_model` or `model`; blank counts as none) the
 * default its provider tab had in effect before as its `preferred_model`:
 * the stored default (OLD_DEFAULT_MODEL_KEYS) when it passes the check that
 * provider made, else the built-in default its settings fell back to
 * (OLD_BUILT_IN_DEFAULTS; Claude API's was worked out, oldClaudeApiDefault).
 * An archived or deleted chat, or one with a model, is not touched. Copilot
 * had no default of its own setting, so its chats stay as they are; they are
 * counted.
 *
 * Runs once: when it finds such chats it writes OLD_CHAT_MODELS_SETTING_KEY
 * in the same transaction, and a later run does nothing. Nothing else reads
 * the old keys. No schema change. Rolling back needs no data change: older
 * code reads `preferred_model` as the chat's model too.
 *
 * Usage: node server/migrations/0056-old-chat-models.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';
import { stripModelTierSuffix } from '../../shared/claude-cloud/repo-url.mjs';
import { LONG_CONTEXT_TOKENS } from '../../shared/context-window-fallbacks.mjs';
import { isDeepSeekModelId } from '../../shared/deepseek-models.mjs';
import {
  claudeLongContextModelId,
  isClaudeLongContextModelId,
  isSafeClaudeModelId,
  isSafeCursorModelId,
  isSafeDeepSeekModelId,
  isSafeGrokModelId,
  isSafeProviderModelId,
} from '../../shared/model-id.mjs';

export const OLD_CHAT_MODELS_SETTING_KEY = 'old_chat_models_stamped';

// Each provider's default model as its settings stored it, by
// runtime_sessions.provider_type. A chat with no runtime session is Copilot's.
export const OLD_DEFAULT_MODEL_KEYS = Object.freeze({
  claude: 'claude_model',
  'claude-api': 'claude_api_model',
  'claude-cloud': 'claude_cloud_default_model',
  cursor: 'cursor_model',
  deepseek: 'deepseek_model',
  grok: 'grok_model',
  openai: 'openai_model',
});

// The default each provider's settings fell back to with none stored, or
// none that passed its check.
export const OLD_BUILT_IN_DEFAULTS = Object.freeze({
  claude: 'claude-sonnet-5',
  'claude-cloud': 'claude-sonnet-5-5',
  cursor: 'composer-2.5',
  deepseek: 'deepseek-flash',
  grok: 'grok-4.5',
  openai: 'gpt-4o',
});

// Claude's models before any were discovered.
const OLD_CLAUDE_MODELS = ['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-4-5'];

const isClaudeApiModelId = (id) => isSafeClaudeModelId(id) && /^claude-/i.test(id);

// The check each provider made of a model id: DeepSeek and the Claude API
// on reading the stored default, Claude Cloud after dropping a tier suffix,
// the others on saving it.
const OLD_MODEL_CHECKS = Object.freeze({
  claude: isSafeClaudeModelId,
  'claude-api': isClaudeApiModelId,
  'claude-cloud': isSafeClaudeModelId,
  cursor: isSafeCursorModelId,
  deepseek: (id) => isSafeDeepSeekModelId(id) && isDeepSeekModelId(id),
  grok: isSafeGrokModelId,
  openai: isSafeProviderModelId,
});

const blank = (column) => `TRIM(COALESCE(${column}, '')) = ''`;

function tableExists(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

function uniqueIds(values, check) {
  const out = [];
  const seen = new Set();
  for (const value of values) {
    const id = String(value ?? '').trim();
    if (!id || seen.has(id.toLowerCase()) || !check(id)) continue;
    seen.add(id.toLowerCase());
    out.push(id);
  }
  return out;
}

/**
 * The Claude API had no built-in default: its settings took the model carried
 * over from the Claude provider, else Claude's default, when the API offered
 * it, else the first Sonnet it offered. It offered the models it discovered
 * (with their 1M-context ids), else Claude's.
 */
function oldClaudeApiDefault(text, list, claudeDefault) {
  const claudeFound = list('claude_models').map((value) => String(value || '').trim()).filter(Boolean);
  const claudeList = uniqueIds([claudeDefault, ...(claudeFound.length ? claudeFound : OLD_CLAUDE_MODELS)], isClaudeApiModelId);
  const claudeKeys = new Set(claudeList.map((id) => id.toLowerCase()));
  const discovered = list('claude_api_models')
    .map((entry) => (typeof entry === 'string' ? { id: entry } : entry || {}))
    .filter((entry) => isClaudeApiModelId(String(entry.id ?? '').trim()) && !isClaudeLongContextModelId(entry.id));
  const offered = discovered.length
    ? uniqueIds(discovered.flatMap((entry) => {
      const longId = claudeLongContextModelId(entry.id);
      const long = (Number(entry.contextWindow) || 0) >= LONG_CONTEXT_TOKENS || claudeKeys.has(longId.toLowerCase());
      return long ? [entry.id, longId] : [entry.id];
    }), isClaudeApiModelId)
    : claudeList;
  const find = (id) => (id ? offered.find((candidate) => candidate.toLowerCase() === id.toLowerCase()) : '');
  const bases = offered.filter((id) => !isClaudeLongContextModelId(id));
  return find(text('claude_api_carried_model')) || find(claudeDefault)
    || bases.find((id) => /sonnet/i.test(id)) || bases[0] || offered[0] || claudeDefault;
}

/** The default each provider tab had in effect, by provider; Copilot has none. */
function oldDefaultModels(readSetting) {
  const text = (key) => String(readSetting(key) || '').trim();
  const list = (key) => {
    try {
      const parsed = JSON.parse(readSetting(key) || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };
  const stored = (provider) => {
    const raw = text(OLD_DEFAULT_MODEL_KEYS[provider]);
    const id = provider === 'claude-cloud' ? stripModelTierSuffix(raw) : raw;
    return id && OLD_MODEL_CHECKS[provider](id) ? id : '';
  };
  const out = {};
  for (const [provider, builtIn] of Object.entries(OLD_BUILT_IN_DEFAULTS)) out[provider] = stored(provider) || builtIn;
  out['claude-api'] = stored('claude-api') || oldClaudeApiDefault(text, list, out.claude);
  return out;
}

/**
 * `{ applied, reason, stamped, unstamped }`: stamped and unstamped count the
 * chats by provider. reason `done` (an earlier run), `none` (no chat lacks
 * a model) or `stamped`.
 */
export function migrateOldChatModels(db, { now = Date.now() } = {}) {
  if (!tableExists(db, 'app_settings')) throw new Error('app_settings is missing');
  if (db.prepare(`SELECT 1 FROM app_settings WHERE key = ?`).get(OLD_CHAT_MODELS_SETTING_KEY)) {
    return { applied: false, reason: 'done', stamped: {}, unstamped: {} };
  }
  const stamped = {};
  const unstamped = {};
  let found = 0;
  db.transaction(() => {
    const chats = db.prepare(`
      SELECT c.id AS id, COALESCE(rs.provider_type, 'github') AS provider
      FROM conversations c LEFT JOIN runtime_sessions rs ON rs.conversation_id = c.id
      WHERE c.archived = 0 AND c.status != 'deleted'
        AND ${blank('c.preferred_model')} AND ${blank('rs.provider_model')} AND ${blank('rs.model')}
    `).all();
    found = chats.length;
    if (!found) return;
    const readSetting = db.prepare(`SELECT value FROM app_settings WHERE key = ?`);
    const defaults = oldDefaultModels((key) => readSetting.get(key)?.value);
    const stamp = db.prepare(`UPDATE conversations SET preferred_model = ? WHERE id = ? AND ${blank('preferred_model')}`);
    for (const chat of chats) {
      const model = Object.hasOwn(defaults, chat.provider) ? defaults[chat.provider] : '';
      const tally = model ? stamped : unstamped;
      if (model) stamp.run(model, chat.id);
      tally[chat.provider] = (tally[chat.provider] || 0) + 1;
    }
    db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING`)
      .run(OLD_CHAT_MODELS_SETTING_KEY, new Date(now).toISOString(), new Date(now).toISOString());
  })();
  return { applied: found > 0, reason: found ? 'stamped' : 'none', stamped, unstamped };
}

/** The one log line of a run that found chats: the counts by provider, nothing of a chat. */
export function oldChatModelsLogLine({ stamped = {}, unstamped = {} } = {}) {
  const list = (counts) => Object.entries(counts).sort(([a], [b]) => a.localeCompare(b))
    .map(([provider, count]) => `${provider} ${count}`).join(', ') || 'none';
  return `[models] migration 0056: old live chats with no model given their provider's former default: stamped ${list(stamped)}; left without (no former default) ${list(unstamped)}`;
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateOldChatModels(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    // The given path, else the database in server/data (oar.db, else the
    // name before 0.9.20); never a new one.
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0056 on ${dbPath}`);
    console.log(result.applied ? `  ${oldChatModelsLogLine(result)}` : `  skipped: ${result.reason === 'done' ? 'it ran before' : 'no live chat lacks a model'}`);
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0056 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
