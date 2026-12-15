// What a provider's model refresh error may echo: its key or token, saved or
// in the relay's environment, cut out before the error is stored, shown in
// Settings or logged (the refresh ledger's `secretsFor`).

import { CLAUDE_API_KEY_SETTING_KEY } from './claude-api-settings-service.mjs';
import { CURSOR_API_KEY_SETTING_KEY } from './cursor-provider-settings.mjs';
import { DEEPSEEK_API_KEY_SETTING_KEY } from './deepseek-settings-service.mjs';
import { GROK_API_KEY_SETTING_KEY } from './grok-provider-settings.mjs';
import { OPENAI_API_KEY_SETTING_KEY } from './openai-provider-settings.mjs';
import { readEnvProviderKeys } from './worker-secret-redaction.mjs';

/** `secretsFor(provider)`: the provider's saved key and token, then its keys in `env`. */
export function createProviderRefreshSecrets({
  readSetting = () => '',
  readCursorToken = () => '',
  readGrokCliKey = () => '',
  env = {},
} = {}) {
  const saved = {
    openai: () => [readSetting(OPENAI_API_KEY_SETTING_KEY)],
    cursor: () => [readSetting(CURSOR_API_KEY_SETTING_KEY), readCursorToken()],
    deepseek: () => [readSetting(DEEPSEEK_API_KEY_SETTING_KEY)],
    'claude-api': () => [readSetting(CLAUDE_API_KEY_SETTING_KEY)],
    grok: () => [readSetting(GROK_API_KEY_SETTING_KEY), readGrokCliKey()],
  };
  return (provider) => [...(saved[provider]?.() || []), ...readEnvProviderKeys(env, provider)];
}
