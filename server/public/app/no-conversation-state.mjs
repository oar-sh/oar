// What the transcript shows while no conversation is open. No DOM here;
// conversation-view.js draws the result into the `.empty-state` node.
//
// Three variants: `setup` when the relay has no provider known to be ready
// (the fresh-install case: point to Settings → Providers, do not pretend
// any provider is set up), `first-chat` when a provider is ready and there are no
// conversations yet, and `pick` when conversations exist but none is open.
// A readiness answer that is unknown counts as ready, as everywhere else.

import { blockingReadinessReasons, isSetupRequired } from './provider-readiness.mjs';
import { t } from './i18n-core.mjs';

export const SETUP_HEADING = t('sidebar.empty.setupHeading', 'Set up a provider');
export const SETUP_TEXT = t('sidebar.empty.setupText', 'Turn on a provider in Settings → Providers: Copilot, Claude, Cursor, OpenAI, Grok or DeepSeek.');

const ACTIONS = Object.freeze({
  openSettings: (primary) => ({ id: 'empty-state-open-settings', action: 'open-settings', label: primary ? t('sidebar.empty.openSettings', 'Open Settings') : t('sidebar.empty.settings', 'Settings'), primary, link: !primary }),
  newChat: (primary) => ({ id: 'empty-state-new-chat', action: 'new-chat', label: `+ ${t('sidebar.empty.newChat', 'New chat')}`, primary, link: false }),
  showConversations: () => ({ id: 'empty-state-show-conversations', action: 'show-conversations', label: t('sidebar.empty.showConversations', 'Show conversations'), primary: false, link: false }),
});

/**
 * @param {object} input
 * @param {object|null} [input.readiness] resolveProviderReadiness()'s answer
 * @param {number} [input.conversationCount] live conversations the client knows
 * @param {boolean} [input.mobile] the sidebar is an off-canvas drawer
 * @returns {{ variant: 'setup' | 'first-chat' | 'pick', icon: string, heading: string, text: string, actions: Array<{ id: string, action: string, label: string, primary: boolean, link: boolean }> }}
 */
export function resolveNoConversationState({ readiness = null, conversationCount = 0, mobile = false } = {}) {
  if (isSetupRequired(readiness)) {
    // A provider that is on but whose SDK failed says why: "turn on Claude"
    // alone would read as wrong to someone who did.
    const reasons = blockingReadinessReasons(readiness);
    return {
      variant: 'setup',
      icon: '⚙️',
      heading: SETUP_HEADING,
      text: reasons.length ? `${SETUP_TEXT} ${reasons.map((text) => `${text.replace(/[.\s]+$/, '')}.`).join(' ')}` : SETUP_TEXT,
      actions: [ACTIONS.openSettings(true), ACTIONS.newChat(false)],
    };
  }
  const count = Math.max(0, Number(conversationCount) || 0);
  if (count === 0) {
    return {
      variant: 'first-chat',
      icon: '🚀',
      heading: t('sidebar.empty.firstChatHeading', 'Start your first chat'),
      text: t('sidebar.empty.firstChatText', 'Pick a model and a folder, and go.'),
      actions: [ACTIONS.newChat(true), ACTIONS.openSettings(false)],
    };
  }
  const actions = [ACTIONS.newChat(true)];
  if (mobile) actions.push(ACTIONS.showConversations());
  actions.push(ACTIONS.openSettings(false));
  return {
    variant: 'pick',
    icon: '💬',
    heading: t('sidebar.empty.pickHeading', 'No conversation open'),
    text: t('sidebar.empty.pickText', 'Pick one from the list or start a new one.'),
    actions,
  };
}
