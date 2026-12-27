// The Features flag for new openai-api (Claude Code bridge) chats. Codex
// (`openai-codex`, "OpenAI") is the picker's OpenAI entry; the bridge stays
// for its existing chats, and new ones only with this flag on (default off)
// until the 0.9.50 bridge work. Read by the picker and the create path.

export const OPENAI_BRIDGE_CHATS_SETTING = 'openai_bridge_chats';

/** Only the exact text 'true' turns it on; empty, unknown or unreadable is off. */
export function openAIBridgeChatsEnabled(readSetting = () => '') {
  let value;
  try {
    value = readSetting(OPENAI_BRIDGE_CHATS_SETTING);
  } catch {
    return false;
  }
  return String(value ?? '').trim().toLowerCase() === 'true';
}

/**
 * Whether a chat may run on openai-api. An existing bridge chat keeps working
 * with the flag off; only a new one needs the flag.
 */
export function openAIBridgeChatAllowed({ readSetting, existing = false } = {}) {
  return existing === true || openAIBridgeChatsEnabled(readSetting);
}
