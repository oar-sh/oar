// The media gallery's logic without the DOM: the query a view asks
// GET /api/media with, month sections, how a gallery item becomes an item of
// the file viewer, what the viewer says about it, and which buttons it gets.

import { isRemotePreviewSource } from './external-link-policy.mjs';
import { fmtDate, t, tp } from './i18n-core.mjs';

// Getters and functions, so each read gives the active language.
export const MEDIA_TEXT = Object.freeze({
  get title() { return t('media.text.title', 'Media'); },
  get tabMedia() { return t('media.text.tabMedia', 'Media'); },
  get tabFiles() { return t('media.text.tabFiles', 'Files'); },
  get tabContext() { return t('media.text.tabContext', 'Context'); },
  get sourceAll() { return t('media.text.sourceAll', 'All'); },
  get sourceMine() { return t('media.text.sourceMine', 'Mine'); },
  get sourceAgent() { return t('media.text.sourceAgent', 'Agent'); },
  get sourceGenerated() { return t('media.text.sourceGenerated', 'Generated'); },
  get allProviders() { return t('media.text.allProviders', 'All providers'); },
  get allSessions() { return t('media.text.allSessions', 'All sessions'); },
  get hideArchived() { return t('media.text.hideArchived', 'Hide archived'); },
  get search() { return t('media.text.search', 'Search name, alt text, session'); },
  get emptyMedia() { return t('media.text.emptyMedia', 'No pictures or videos yet.'); },
  get emptyFiles() { return t('media.text.emptyFiles', 'No files yet.'); },
  get emptyFiltered() { return t('media.text.emptyFiltered', 'Nothing matches these filters.'); },
  get loading() { return t('common.status.loading', 'Loading…'); },
  get loadMore() { return t('media.text.loadMore', 'Load more'); },
  get failed() { return t('media.text.failed', 'Could not load the media.'); },
  indexing: (count) => t('media.text.indexing', 'Indexing older messages… ({count} left)', { count: count >= 10001 ? '10,000+' : count }),
  missing: (count) => tp('media.text.missing', { one: '{count} missing file is not shown.', other: '{count} missing files are not shown.' }, { count }),
  get sourceLabel() { return t('media.text.sourceLabel', 'Source'); },
  get providerLabel() { return t('media.text.providerLabel', 'Provider'); },
  get sessionLabel() { return t('common.label.session', 'Session'); },
  get untitled() { return t('media.text.untitled', 'picture'); },
  get copied() { return t('media.text.copied', 'Copied.'); },
  get copyFailed() { return t('media.text.copyFailed', 'Could not copy.'); },
  get openInSession() { return t('media.text.openInSession', 'Open in session'); },
  get copyPath() { return t('media.text.copyPath', 'Copy path'); },
  get copyLink() { return t('common.action.copyLink', 'Copy link'); },
  get fromYou() { return `👤 ${t('media.text.fromYou', 'You')}`; },
  get fromAgent() { return `🤖 ${t('media.text.fromAgent', 'Agent')}`; },
  get generated() { return `✨ ${t('media.text.generated', 'Generated')}`; },
  remote: '🌐',
  remoteOpen: (host) => t('media.text.remoteOpen', 'Open on {host}', { host }),
  get remoteOpenGeneric() { return t('media.text.remoteOpenGeneric', 'Open link'); },
  get remoteNote() { return t('media.text.remoteNote', 'Not loaded here: pictures and videos from other sites stay on their site.'); },
  get archived() { return t('media.text.archived', 'archived'); },
  inMessages: (count) => t('media.text.inMessages', 'in {count} messages', { count }),
});

export const MEDIA_PAGE_SIZE = 60;

/** The query string of one page of a gallery view. */
export function mediaQuery({
  category = 'media',
  conversationId = '',
  source = 'all',
  provider = '',
  hideArchived = false,
  q = '',
  cursor = '',
  limit = MEDIA_PAGE_SIZE,
} = {}) {
  const params = new URLSearchParams();
  params.set('category', category === 'file' ? 'file' : 'media');
  if (conversationId) params.set('conversationId', conversationId);
  if (source && source !== 'all') params.set('source', source);
  if (provider) params.set('provider', provider);
  if (hideArchived) params.set('archived', 'hide');
  const text = String(q || '').trim();
  if (text) params.set('q', text);
  if (cursor) params.set('cursor', cursor);
  params.set('limit', String(limit));
  return params.toString();
}

/** Items grouped by the month of their message, newest first as they come: `[{ key, label, items }]`. */
export function groupByMonth(items, { locale, timeZone } = {}) {
  const sections = [];
  for (const item of Array.isArray(items) ? items : []) {
    const date = new Date(item?.timestamp);
    const valid = !Number.isNaN(date.getTime());
    const parts = valid
      ? new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', timeZone }).formatToParts(date)
      : [];
    const year = parts.find((part) => part.type === 'year')?.value || '';
    const month = parts.find((part) => part.type === 'month')?.value || '';
    const key = valid ? `${year}-${month}` : 'unknown';
    let section = sections[sections.length - 1];
    if (!section || section.key !== key) {
      const options = { year: 'numeric', month: 'long', timeZone };
      const label = valid ? (locale ? date.toLocaleDateString(locale, options) : fmtDate(date, options)) : '';
      section = { key, label, items: [] };
      sections.push(section);
    }
    section.items.push(item);
  }
  return sections;
}

export function formatMediaSize(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

/** The icon of a row of the Files tab. */
export function mediaFileIcon(item) {
  if (item?.mediaKind === 'pdf') return '📄';
  if (item?.mediaKind === 'audio') return '🎵';
  return '📎';
}

/** The badge of an item: who it came from. */
export function mediaSourceBadge(item) {
  if (item?.origin === 'generated') return MEDIA_TEXT.generated;
  return item?.sender === 'me' ? MEDIA_TEXT.fromYou : MEDIA_TEXT.fromAgent;
}

// An absolute address of this very origin: loaded like a relay file.
function isOwnWebAddress(text) {
  const origin = globalThis.window?.location?.origin;
  if (!origin || !/^https?:\/\//i.test(text)) return false;
  try { return new URL(text).origin === origin; } catch { return false; }
}

/**
 * What a picture or video that lives on a web address becomes: never loaded
 * (the page's policy, server/services/app-shell-csp.mjs, allows its own origin
 * only, and a URL an agent picks can carry data out), so a placeholder that
 * says where it lives. `href` is set only for an address of another http(s)
 * origin (the helper the chat's markdown images use), which becomes a link; any
 * other address (a `javascript:` URL, say) is text only. Null for an item that
 * has no web address or has a relay route.
 */
export function mediaRemote(item) {
  if (!item || item.contentUrl) return null;
  const text = String(item.remoteUrl || '').trim();
  if (!text) return null;
  if (!isRemotePreviewSource(text)) return isOwnWebAddress(text) ? null : { text, href: '', host: '' };
  const parsed = new URL(text, globalThis.window?.location?.origin);
  return { text, href: parsed.href, host: parsed.host };
}

/** What the viewer says for a remote item: its title, name, a line, and the link out (none for a non-web address). */
export function mediaRemoteCard(remote) {
  const { text = '', href = '', host = '' } = remote || {};
  return {
    title: host ? t('media.remote.hostedOn', 'Hosted on {host}', { host }) : t('media.remote.notWebAddress', 'Not a web address'),
    name: host || text,
    meta: href ? MEDIA_TEXT.remoteNote : text,
    href,
    label: host ? MEDIA_TEXT.remoteOpen(host) : MEDIA_TEXT.remoteOpenGeneric,
  };
}

/** The address the viewer loads an item from: the relay's route or an address of this origin; '' for another site's picture (never loaded). */
export function mediaHref(item, base = '') {
  if (item?.contentUrl) return `${base}${item.contentUrl}`;
  const own = String(item?.remoteUrl || '').trim();
  return mediaRemote(item) === null && isOwnWebAddress(own) ? own : '';
}

/** A file viewer gallery item for a media item. */
export function mediaViewerItem(item, base = '') {
  return {
    key: `media:${item.id}`,
    source: 'upload',
    href: mediaHref(item, base),
    // A picture on another site: the viewer says where it lives and loads nothing.
    remote: mediaRemote(item),
    name: String(item?.name || item?.alt || MEDIA_TEXT.untitled),
    mime: String(item?.mime || (item?.mediaKind === 'video' ? 'video/mp4' : item?.mediaKind === 'image' ? 'image/png' : '')),
    size: Number.isFinite(item?.sizeBytes) ? item.sizeBytes : 0,
    media: item,
  };
}

export function formatMediaDate(timestamp, locale = undefined) {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  const options = { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' };
  // No locale named: the browser's, as RC3's toLocaleString(undefined) (fmtDate's format locale).
  return locale ? date.toLocaleString(locale, options) : fmtDate(date, options);
}

/** The caption line: session title · date · who · how often · archived. */
export function mediaCaption(item, { locale } = {}) {
  if (!item) return '';
  const parts = [
    String(item.conversationTitle || '').trim(),
    formatMediaDate(item.timestamp, locale),
    mediaSourceBadge(item) + (item.remoteUrl ? ` ${MEDIA_TEXT.remote}` : ''),
  ];
  if (Number(item.occurrences) > 1) parts.push(MEDIA_TEXT.inMessages(Number(item.occurrences)));
  if (item.archived) parts.push(MEDIA_TEXT.archived);
  return parts.filter(Boolean).join(' · ');
}

/** What "Copy path / Copy link" copies, or '' when there is nothing useful (uploads, data images). */
export function mediaCopyTarget(item) {
  if (item?.path) return { label: MEDIA_TEXT.copyPath, text: String(item.path) };
  if (item?.remoteUrl) return { label: MEDIA_TEXT.copyLink, text: String(item.remoteUrl) };
  return null;
}

/**
 * The viewer gallery for a list of media items, open at `index`. `loadMore`
 * resolves the next page of media items (or null); `actions` carries what
 * the page does for "Open in session" and copying.
 */
export function mediaViewerGallery(items, index, {
  base = '',
  hasMore = false,
  loadMore = null,
  openInSession = null,
  copyText = null,
  locale,
} = {}) {
  const viewerItems = items.map((item) => mediaViewerItem(item, base));
  return {
    source: 'media',
    items: viewerItems,
    index,
    hasMore: Boolean(hasMore && loadMore),
    loadMore: loadMore
      ? async () => {
        const page = await loadMore();
        return {
          items: (page?.items || []).map((item) => mediaViewerItem(item, base)),
          hasMore: Boolean(page?.hasMore),
        };
      }
      : null,
    describe(viewerItem) {
      const item = viewerItem?.media;
      if (!item) return null;
      const actions = [];
      if (typeof openInSession === 'function' && item.conversationId && item.messageId) {
        actions.push({ id: 'open-in-session', label: MEDIA_TEXT.openInSession, run: () => openInSession(item) });
      }
      const copy = mediaCopyTarget(item);
      if (copy && typeof copyText === 'function') {
        actions.push({ id: 'copy-location', label: copy.label, run: () => copyText(copy.text) });
      }
      return { caption: mediaCaption(item, { locale }), actions };
    },
  };
}
