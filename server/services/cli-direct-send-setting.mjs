'use strict';

// Settings → Security → "Direct prompts from host scripts": whether the CLI
// token (`oar agent-token`) may prompt a session with POST /api/message
// itself, as before agent tokens were sent through relay_tool send. Off by
// default. Only the `cliToken` rule of AGENT_DIRECT_SEND_RULES follows it; a
// session's own agent token stays refused (agent-session-reach.mjs).
//
// The value is read from app_settings on every send, so a change applies at
// once. Only the stored text '1' is on: a missing row, an unreadable table or
// any other text is off.

import { AGENT_DIRECT_SEND_RULES } from './agent-session-reach.mjs';

export const CLI_DIRECT_SEND_SETTING_KEY = 'agent_cli_direct_send';

/** True only when the stored value is exactly '1'. */
export function readCliDirectSend(stmts) {
  try {
    const value = stmts?.getAppSetting?.get?.(CLI_DIRECT_SEND_SETTING_KEY)?.value;
    return value === '1';
  } catch {
    return false;
  }
}

/** Stores a strict boolean; anything else is refused unstored. */
export function saveCliDirectSend(stmts, enabled, nowIso = new Date().toISOString()) {
  if (typeof enabled !== 'boolean') return { ok: false, error: 'enabled must be true or false.' };
  const write = stmts?.upsertAppSetting;
  if (!write || typeof write.run !== 'function') return { ok: false, error: 'The setting cannot be stored on this relay.' };
  write.run(CLI_DIRECT_SEND_SETTING_KEY, enabled ? '1' : '0', nowIso);
  return { ok: true, enabled: readCliDirectSend(stmts) };
}

/** The direct-send rules as they stand now: the constants, with `cliToken` from the setting. */
export function directSendRulesNow(stmts) {
  return { ...AGENT_DIRECT_SEND_RULES, cliToken: readCliDirectSend(stmts) };
}

function lower(value) {
  return String(value ?? '').trim().toLowerCase();
}

/**
 * What a host script's direct send would change on the session, before any
 * effect: the fields it names that differ from the session's own. A name
 * equal to the current value is no change; one left out never is.
 *
 * @param {object} named    { model, reasoningEffort, relayMode, provider, billing, contextTier, imagePaths, image, imageTarget }
 * @param {object} current  { model, reasoningEffort, relayMode, provider, billing }
 * @returns {string[]} the changed fields, in a fixed order ([] when none)
 */
export function hostScriptSendChanges(named = {}, current = {}) {
  const changes = [];
  const differs = (key) => !!lower(named[key]) && lower(named[key]) !== lower(current[key]);
  if (differs('model')) changes.push('model');
  if (differs('reasoningEffort')) changes.push('effort');
  if (differs('relayMode')) changes.push('mode');
  if (differs('provider')) changes.push('provider');
  if (differs('billing')) changes.push('billing');
  if (lower(named.contextTier) && lower(named.contextTier) !== 'default') changes.push('context tier');
  // Images by path, image options and an image edit are relay_tool send's.
  const paths = named.imagePaths;
  if (Array.isArray(paths) ? paths.length > 0 : !!lower(paths)) changes.push('image paths');
  if (named.image != null && (typeof named.image !== 'object' || Object.keys(named.image).length > 0)) changes.push('image options');
  if (named.imageTarget != null) changes.push('image edit');
  return changes;
}

export const HOST_SCRIPT_SEND_CHANGE_CODE = 'HOST_SCRIPT_SEND_CHANGE';
export const HOST_SCRIPT_SEND_ARCHIVED_CODE = 'HOST_SCRIPT_SEND_ARCHIVED';

export function hostScriptSendChangeRefusal(conversationId, changes) {
  return {
    ok: false,
    code: HOST_SCRIPT_SEND_CHANGE_CODE,
    conversationId,
    changes,
    error: `A host script's direct prompt is queued as the session stands; it does not set the ${changes.join(', ')}. Leave ${changes.length > 1 ? 'them' : 'it'} out, or use relay_tool send, where this relay's rules for agents apply. Nothing was sent.`,
  };
}

export function hostScriptSendArchivedRefusal(conversationId) {
  return {
    ok: false,
    code: HOST_SCRIPT_SEND_ARCHIVED_CODE,
    conversationId,
    error: 'This session is archived. A host script\'s prompt does not unarchive it; unarchive it in the app first. Nothing was sent.',
  };
}
