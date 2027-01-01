// Whether archiving a conversation asks first. Archiving stops the chat's
// worker, so a chat whose worker is live (the sidebar's green state, idle or
// not) or whose turn is running asks before it goes; an offline chat archives
// at once. A session with unanswered cards (relay_tool `ask`) asks whether to
// keep them (they stay answerable in the Inbox under "Show cards from
// archived sessions"), withdraw them (they close, nobody is told), or
// cancel; the relay keeps them when the archive does not say (POST
// /api/conversation/:id/archive `{ asks }`); inbox-ui.js draws that modal.
// DOM-free so the decision is unit-testable.

import { t, tp } from './i18n-core.mjs';

/**
 * The confirmation an archive needs, or null when it goes through at once.
 * `visualState` is the sidebar row's state (resolveConversationUiState), and
 * `running` whether a turn of the chat is running as far as the page knows.
 */
export function archiveConfirmationFor({ archived = false, visualState = '', running = false } = {}) {
  if (archived === true) return null;
  if (running === true) {
    return {
      reason: 'running',
      message: t('sidebar.archive.runningMessage', 'Archive this session? It is still working on a reply.'),
      detail: t('sidebar.archive.runningDetail', 'The relay archives it only once the turn has stopped.'),
    };
  }
  if (String(visualState || '').trim().toLowerCase() === 'ready') {
    return {
      reason: 'active',
      message: t('sidebar.archive.activeMessage', 'Archive this session? Its process is still active.'),
      detail: t('sidebar.archive.activeDetail', 'Archiving stops the idle process. The chat stays in the Archived view.'),
    };
  }
  return null;
}

export const ARCHIVE_CARDS_KEEP = 'keep';
export const ARCHIVE_CARDS_WITHDRAW = 'withdraw';

function toText(value) {
  return String(value ?? '').trim();
}

/**
 * The pending cards in `conversationId` among the asks GET
 * /api/relay-asks?conversationId= answered (`{ asks }`), 0 when unknown.
 */
export function openCardCount(payload, conversationId) {
  const id = toText(conversationId);
  const asks = Array.isArray(payload?.asks) ? payload.asks : [];
  return asks.filter((ask) => toText(ask?.status) === 'pending' && (!id || toText(ask?.conversationId) === id)).length;
}

/**
 * What the modal says for `count` unanswered cards, with the archive's own
 * confirmation (archiveConfirmationFor) when it has one; null with no card.
 */
export function archiveCardsWarning({ count = 0, confirmation = null } = {}) {
  const n = Math.max(0, Math.trunc(Number(count) || 0));
  if (!n) return null;
  return {
    message: tp('sidebar.archive.cardsMessage', {
      one: 'This session has {count} unanswered card in the Inbox.',
      other: 'This session has {count} unanswered cards in the Inbox.',
    }, { count: n }),
    details: [
      ...(confirmation ? [toText(confirmation.message), toText(confirmation.detail)].filter(Boolean) : []),
      tp('sidebar.archive.cardsChoice', {
        one: 'Keep it: it stays answerable in the Inbox under "Show cards from archived sessions". Withdraw it: it closes and nobody is told.',
        other: 'Keep them: they stay answerable in the Inbox under "Show cards from archived sessions". Withdraw them: they close and nobody is told.',
      }, { count: n }),
    ],
    keepLabel: tp('sidebar.archive.keep', { one: 'Archive, keep the card', other: 'Archive, keep the cards' }, { count: n }),
    withdrawLabel: tp('sidebar.archive.withdraw', { one: 'Archive, withdraw the card', other: 'Archive, withdraw the cards' }, { count: n }),
  };
}

/** The archive request's body for a choice; `{}` (the relay keeps them) for none. */
export function archiveCardsBody(choice) {
  if (choice === ARCHIVE_CARDS_WITHDRAW) return { asks: ARCHIVE_CARDS_WITHDRAW };
  if (choice === ARCHIVE_CARDS_KEEP) return { asks: ARCHIVE_CARDS_KEEP };
  return {};
}
