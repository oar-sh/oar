// The 🔍 search's scope: the tab above its field, "This conversation" (the
// open chat's messages only) or "Whole relay" (every chat's, as before). The
// last tab picked is kept in localStorage (`oar_message_search_scope`); with
// no chat open the search covers the whole relay, whatever the tab.
// Pure: the storage is handed in.

import { t } from './i18n-core.mjs';

export const MESSAGE_SEARCH_SCOPE_STORAGE_KEY = 'oar_message_search_scope';
export const SEARCH_SCOPE_CONVERSATION = 'conversation';
export const SEARCH_SCOPE_RELAY = 'relay';
export const MESSAGE_SEARCH_SCOPES = Object.freeze([SEARCH_SCOPE_CONVERSATION, SEARCH_SCOPE_RELAY]);

export function normalizeSearchScope(value) {
  return value === SEARCH_SCOPE_CONVERSATION ? SEARCH_SCOPE_CONVERSATION : SEARCH_SCOPE_RELAY;
}

/** The tab last picked; the whole relay when none is stored or storage fails. */
export function readSearchScope(storage) {
  try {
    return normalizeSearchScope(storage?.getItem?.(MESSAGE_SEARCH_SCOPE_STORAGE_KEY));
  } catch {
    return SEARCH_SCOPE_RELAY;
  }
}

export function storeSearchScope(storage, scope) {
  try {
    storage?.setItem?.(MESSAGE_SEARCH_SCOPE_STORAGE_KEY, normalizeSearchScope(scope));
  } catch {
    // A full or blocked storage only forgets the tab.
  }
}

/**
 * What a search covers: `{ scope, conversationId }`, the conversation scope
 * only with a chat open (`conversationId` then that chat's id, else '').
 */
export function effectiveSearchScope(scope, openConversationId) {
  const conversationId = String(openConversationId || '').trim();
  if (normalizeSearchScope(scope) === SEARCH_SCOPE_CONVERSATION && conversationId) {
    return { scope: SEARCH_SCOPE_CONVERSATION, conversationId };
  }
  return { scope: SEARCH_SCOPE_RELAY, conversationId: '' };
}

export function searchScopePlaceholder(scope) {
  return normalizeSearchScope(scope) === SEARCH_SCOPE_CONVERSATION
    ? t('inbox.search.placeholderConversation', 'Search this conversation…')
    : t('inbox.search.placeholderRelay', 'Search all conversation messages…');
}

// The empty list's hint, before a query is long enough.
export function messageSearchHint() {
  return t('inbox.search.hint', 'Type at least 2 characters. Several words: each must occur. "Quotes" find an exact phrase.');
}
