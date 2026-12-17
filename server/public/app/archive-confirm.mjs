// Whether archiving a conversation asks first. Archiving stops the chat's
// worker, so a chat whose worker is live (the sidebar's green state, idle or
// not) or whose turn is running asks before it goes; an offline chat archives
// at once. A session with unanswered cards (relay_tool `ask`) asks whether to
// keep them (they stay answerable in the Inbox under "Show cards from
// archived sessions"), withdraw them (they close, nobody is told), or
// cancel; the relay keeps them when the archive does not say (POST
// /api/conversation/:id/archive `{ asks }`); inbox-ui.js draws that modal.
// DOM-free so the decision is unit-testable.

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
      message: 'Archive this session? It is still working on a reply.',
      detail: 'The relay archives it only once the turn has stopped.',
    };
  }
  if (String(visualState || '').trim().toLowerCase() === 'ready') {
    return {
      reason: 'active',
      message: 'Archive this session? Its process is still active.',
      detail: 'Archiving stops the idle process. The chat stays in the Archived view.',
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
  const cards = n === 1 ? '1 unanswered card' : `${n} unanswered cards`;
  return {
    message: `This session has ${cards} in the Inbox.`,
    details: [
      ...(confirmation ? [toText(confirmation.message), toText(confirmation.detail)].filter(Boolean) : []),
      `Keep ${n === 1 ? 'it' : 'them'}: ${n === 1 ? 'it stays' : 'they stay'} answerable in the Inbox under "Show cards from archived sessions". Withdraw ${n === 1 ? 'it' : 'them'}: ${n === 1 ? 'it closes' : 'they close'} and nobody is told.`,
    ],
    keepLabel: n === 1 ? 'Archive, keep the card' : 'Archive, keep the cards',
    withdrawLabel: n === 1 ? 'Archive, withdraw the card' : 'Archive, withdraw the cards',
  };
}

/** The archive request's body for a choice; `{}` (the relay keeps them) for none. */
export function archiveCardsBody(choice) {
  if (choice === ARCHIVE_CARDS_WITHDRAW) return { asks: ARCHIVE_CARDS_WITHDRAW };
  if (choice === ARCHIVE_CARDS_KEEP) return { asks: ARCHIVE_CARDS_KEEP };
  return {};
}
