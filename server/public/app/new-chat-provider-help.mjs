// The line under New Chat's provider picker: how a chat of that provider runs
// and what it is billed to. No DOM; journal-view.js puts it in the modal.

import { CLAUDE_CLOUD_PROVIDER } from './claude-cloud-ui.mjs';
import { t } from './i18n-core.mjs';

// Worded once, at import: the page's locale is set before the app loads.
const HELP_BY_PROVIDER = Object.freeze({
  'openai-image': t('newChat.help.openaiImage', 'OpenAI image chats call the Images API directly using your BYOK key.'),
  openai: t('newChat.help.openai', 'OpenAI models use your saved BYOK API key.'),
  // OpenAI over Codex: the picker's "OpenAI API" entry, on the key.
  'openai-codex': t('newChat.help.openaiCodex', "OpenAI's Codex engine on the relay host, billed per call to your API key."),
  'codex-plan': t('newChat.help.codexPlan', 'Codex on the relay host, on your ChatGPT plan: no API key, its usage counts against the plan.'),
  // Native OpenAI: Claude Code through the relay's bridge, not the Copilot
  // CLI's worker the BYOK provider runs in.
  'openai-api': t('newChat.help.openaiApi', "Claude Code engine chats run Claude Code on the relay host against OpenAI's own API, billed per call to your API key."),
  gemini: t('newChat.help.gemini', "Gemini API chats run Claude Code on the relay host against Google's Gemini API, billed to the Gemini API key saved in Settings."),
  claude: t('newChat.help.claude', "Claude chats run through the Claude Agent SDK with the relay host's Claude login."),
  'claude-api': t('newChat.help.claudeApi', 'Claude API chats run through the Claude Agent SDK on the API key saved in Settings, billed to its Claude Console organisation. The chat can switch to the subscription later.'),
  [CLAUDE_CLOUD_PROVIDER]: t('newChat.help.claudeCloud', "Claude Cloud chats run in a sandbox at Anthropic on a clone of a GitHub repository, billed to the relay host's Claude account."),
  cursor: t('newChat.help.cursor', 'Cursor chats run through the Cursor Agent SDK using your saved Cursor API key.'),
  grok: t('newChat.help.grok', "Grok chats use the xAI API key saved in Settings, otherwise XAI_API_KEY in the relay's environment, otherwise the host's grok login (under tmux, an XAI_API_KEY in ~/.profile comes before the login)."),
  deepseek: t('newChat.help.deepseek', "DeepSeek chats run Claude Code on the relay host against DeepSeek's API, billed to your saved DeepSeek key."),
  github: t('newChat.help.github', 'Copilot chats run on the GitHub Copilot CLI and its login on the relay host.'),
});

/** The help line for a New Chat provider value; '' for one it does not know. */
export function newChatProviderHelpText(provider = '') {
  return HELP_BY_PROVIDER[String(provider || '').trim().toLowerCase()] || '';
}
