import { currentConvId, escHtml, IS_SHARED_VIEW } from './store.js';
import { searchMessages } from './api-client.js';
import { fmtDate, t, tp } from './i18n-core.mjs';
import {
  messageSearchHint,
  effectiveSearchScope,
  readSearchScope,
  searchScopePlaceholder,
  storeSearchScope,
} from './message-search-scope.mjs';

const SEARCH_PAGE_SIZE = 40;
const SEARCH_DEBOUNCE_MS = 220;
// A result's time as toLocaleString() wrote it, in the app's language.
const RESULT_TIME_FORMAT = Object.freeze({ year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });

// The browser's localStorage; reading it can throw (storage blocked).
function browserStorage() {
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

const searchState = {
  query: '',
  // The tab picked, and what the results shown cover (scope and chat).
  scope: readSearchScope(browserStorage()),
  resultsScope: null,
  resultsScopeKey: '',
  results: [],
  offset: 0,
  hasMore: false,
  loading: false,
  error: '',
  selectedKey: '',
  scrollTop: 0,
  requestSeq: 0,
  debounceTimer: null,
};

let handlers = {
  openConversation: null,
};

function getSearchElements() {
  return {
    modal: document.getElementById('message-search-modal'),
    input: document.getElementById('message-search-input'),
    list: document.getElementById('message-search-results'),
    status: document.getElementById('message-search-status'),
    closeBtn: document.getElementById('message-search-close'),
    clearBtn: document.getElementById('message-search-clear'),
    scopeTabs: [...document.querySelectorAll('#message-search-modal [data-search-scope]')],
  };
}

function currentSearchScope() {
  return effectiveSearchScope(searchState.scope, currentConvId);
}

function scopeKey({ scope, conversationId }) {
  return `${scope}:${conversationId}`;
}

// The tabs show the tab picked; "This conversation" cannot be picked with no
// chat open, and the search then covers the whole relay.
function renderSearchScope() {
  const { input, scopeTabs } = getSearchElements();
  const { scope } = currentSearchScope();
  const hasConversation = !!String(currentConvId || '').trim();
  for (const tab of scopeTabs) {
    const tabScope = tab.getAttribute('data-search-scope');
    const selected = tabScope === scope;
    tab.classList.toggle('active', selected);
    tab.setAttribute('aria-selected', selected ? 'true' : 'false');
    tab.disabled = tabScope === 'conversation' && !hasConversation;
    tab.title = tab.disabled ? t('inbox.search.scopeNeedsConversation', 'Open a conversation to search only its messages') : '';
  }
  if (input) input.placeholder = searchScopePlaceholder(scope);
}

function resultKey(result) {
  const conversationId = String(result?.conversationId || '').trim();
  const messageId = String(result?.messageId || '').trim();
  return `${conversationId}:${messageId}`;
}

function renderSearchResults() {
  const { list, status } = getSearchElements();
  if (!list || !status) return;
  status.textContent = searchState.error
    || (searchState.loading
      ? t('inbox.search.searching', 'Searching…')
      : (searchState.results.length
        ? tp('inbox.search.results', { one: '{count} result', other: '{count} results' }, { count: searchState.results.length })
        : t('inbox.search.noResults', 'No results')));
  if (!searchState.results.length) {
    list.innerHTML = `<div class="message-search-empty">${escHtml(searchState.query.length < 2 ? messageSearchHint() : (searchState.error || t('inbox.search.noMatches', 'No matches found.')))}</div>`;
    return;
  }
  list.innerHTML = searchState.results.map((item) => {
    const key = resultKey(item);
    const activeClass = key === searchState.selectedKey ? ' active' : '';
    const title = String(item.conversationTitle || t('inbox.search.untitledConversation', 'Conversation')).trim();
    const snippet = String(item.snippet || '').trim() || t('inbox.search.noText', '(no text)');
    const snippetHtml = escHtml(snippet)
      .replaceAll('&lt;mark&gt;', '<mark>')
      .replaceAll('&lt;/mark&gt;', '</mark>');
    const role = String(item.role || '').trim() || t('inbox.search.unknownRole', 'message');
    const when = String(item.timestamp || '').trim() || '';
    return `
      <button type="button" class="message-search-result${activeClass}" data-search-key="${escHtml(key)}" data-search-conversation="${escHtml(item.conversationId)}" data-search-message="${escHtml(item.messageId)}">
        <div class="message-search-result-title">${escHtml(title)}</div>
        <div class="message-search-result-meta">${escHtml(role)}${when ? ` · ${escHtml(fmtDate(when, RESULT_TIME_FORMAT))}` : ''}</div>
        <div class="message-search-result-snippet">${snippetHtml}</div>
      </button>
    `;
  }).join('');
  if (searchState.hasMore) {
    list.insertAdjacentHTML('beforeend', `<div class="message-search-loading-more">${escHtml(t('inbox.search.scrollForMore', 'Scroll for more…'))}</div>`);
  }
}

async function runMessageSearch({ reset = false } = {}) {
  const { input } = getSearchElements();
  // A new search takes what the field holds, an emptied field too (it shows
  // the hint); a further page continues the query its results are for.
  const query = reset ? String(input?.value ?? searchState.query).trim() : searchState.query;
  if (reset) {
    searchState.query = query;
    searchState.resultsScope = currentSearchScope();
    searchState.resultsScopeKey = scopeKey(searchState.resultsScope);
    searchState.offset = 0;
    searchState.results = [];
    searchState.hasMore = false;
    searchState.error = '';
    searchState.selectedKey = '';
    renderSearchResults();
  }
  if (query.length < 2) {
    // An answer still on its way is for a query no longer in the field.
    searchState.requestSeq += 1;
    searchState.loading = false;
    renderSearchResults();
    return;
  }
  // A new search replaces one still running (its answer is dropped by
  // requestSeq); a further page waits for the one loading.
  if (searchState.loading && !reset) return;
  searchState.loading = true;
  renderSearchResults();
  const reqId = ++searchState.requestSeq;
  const result = await searchMessages({
    query,
    conversationId: searchState.resultsScope?.conversationId || '',
    limit: SEARCH_PAGE_SIZE,
    offset: reset ? 0 : searchState.offset,
  });
  if (reqId !== searchState.requestSeq) return;
  searchState.loading = false;
  if (!result) {
    searchState.error = t('inbox.search.failed', 'Search failed.');
    renderSearchResults();
    return;
  }
  const incoming = Array.isArray(result.results) ? result.results : [];
  if (reset) {
    searchState.results = incoming;
  } else {
    const seen = new Set(searchState.results.map((item) => resultKey(item)));
    for (const row of incoming) {
      const key = resultKey(row);
      if (!seen.has(key)) {
        seen.add(key);
        searchState.results.push(row);
      }
    }
  }
  searchState.offset = Number(result?.pageInfo?.nextOffset ?? (searchState.results.length));
  searchState.hasMore = !!result?.pageInfo?.hasMore;
  searchState.error = '';
  renderSearchResults();
}

function scheduleSearchDebounced() {
  if (searchState.debounceTimer) {
    window.clearTimeout(searchState.debounceTimer);
  }
  searchState.debounceTimer = window.setTimeout(() => {
    searchState.debounceTimer = null;
    void runMessageSearch({ reset: true });
  }, SEARCH_DEBOUNCE_MS);
}

function openMessageSearchModal() {
  if (IS_SHARED_VIEW) return;
  const { modal, input, list } = getSearchElements();
  if (!modal || !input || !list) return;
  modal.classList.add('visible');
  modal.setAttribute('aria-hidden', 'false');
  input.value = searchState.query;
  renderSearchScope();
  // Results of another chat, or of the relay while one is open now, are
  // searched again for what the tab covers now.
  if (searchState.query.length >= 2 && searchState.resultsScopeKey !== scopeKey(currentSearchScope())) {
    searchState.scrollTop = 0;
    void runMessageSearch({ reset: true });
  }
  renderSearchResults();
  requestAnimationFrame(() => {
    list.scrollTop = searchState.scrollTop;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  });
}

function closeMessageSearchModal() {
  const { modal, list } = getSearchElements();
  if (!modal) return;
  if (list) searchState.scrollTop = list.scrollTop;
  modal.classList.remove('visible');
  modal.setAttribute('aria-hidden', 'true');
}

// What a search found, and the request still running (its answer is dropped).
function resetSearchRuntime() {
  searchState.resultsScope = null;
  searchState.resultsScopeKey = '';
  searchState.results = [];
  searchState.offset = 0;
  searchState.hasMore = false;
  searchState.loading = false;
  searchState.error = '';
  searchState.selectedKey = '';
  searchState.scrollTop = 0;
  searchState.requestSeq += 1;
  if (searchState.debounceTimer) {
    window.clearTimeout(searchState.debounceTimer);
    searchState.debounceTimer = null;
  }
}

function clearMessageSearchRuntimeState() {
  closeMessageSearchModal();
  searchState.query = '';
  resetSearchRuntime();
  renderSearchResults();
}

// The socket connected, the first time or back after a drop: results may be
// stale, and a request still running answers for the old connection. A closed
// search starts afresh on its next open; an open one stays open with what its
// field holds and searches that again.
function refreshMessageSearchAfterConnect() {
  const { modal } = getSearchElements();
  if (!modal?.classList.contains('visible')) {
    clearMessageSearchRuntimeState();
    return;
  }
  resetSearchRuntime();
  void runMessageSearch({ reset: true });
}

function bindMessageSearchEvents() {
  const { modal, input, list, closeBtn, clearBtn, scopeTabs } = getSearchElements();
  if (!modal || !input || !list || !closeBtn || !clearBtn) return;
  if (modal.dataset.bound === '1') return;
  modal.dataset.bound = '1';

  for (const tab of scopeTabs) {
    tab.addEventListener('click', (event) => {
      event.preventDefault();
      const scope = tab.getAttribute('data-search-scope');
      if (tab.disabled || scope === searchState.scope) return;
      searchState.scope = scope;
      storeSearchScope(browserStorage(), scope);
      renderSearchScope();
      list.scrollTop = 0;
      searchState.scrollTop = 0;
      void runMessageSearch({ reset: true });
      input.focus();
    });
  }

  closeBtn.addEventListener('click', (event) => {
    event.preventDefault();
    closeMessageSearchModal();
  });
  clearBtn.addEventListener('click', (event) => {
    event.preventDefault();
    clearMessageSearchRuntimeState();
  });
  modal.addEventListener('click', (event) => {
    if (event.target === modal) closeMessageSearchModal();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (!modal.classList.contains('visible')) return;
    closeMessageSearchModal();
  });
  input.addEventListener('input', () => {
    scheduleSearchDebounced();
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void runMessageSearch({ reset: true });
    }
  });
  list.addEventListener('scroll', () => {
    searchState.scrollTop = list.scrollTop;
    const remaining = list.scrollHeight - list.clientHeight - list.scrollTop;
    if (remaining <= 120 && searchState.hasMore && !searchState.loading) {
      void runMessageSearch({ reset: false });
    }
  }, { passive: true });
  list.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest('[data-search-conversation][data-search-message]') : null;
    if (!target) return;
    const conversationId = String(target.getAttribute('data-search-conversation') || '').trim();
    const messageId = String(target.getAttribute('data-search-message') || '').trim();
    if (!conversationId || !messageId) return;
    searchState.selectedKey = String(target.getAttribute('data-search-key') || '').trim();
    renderSearchResults();
    closeMessageSearchModal();
    void handlers.openConversation?.(conversationId, {
      aroundMessageId: messageId,
      focusMessageId: messageId,
    });
  });
}

export function initMessageSearchView({ openConversation } = {}) {
  handlers = {
    openConversation: typeof openConversation === 'function' ? openConversation : null,
  };
  bindMessageSearchEvents();
  renderSearchScope();
  renderSearchResults();
}

export {
  openMessageSearchModal,
  closeMessageSearchModal,
  refreshMessageSearchAfterConnect,
};
