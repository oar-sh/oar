// Settings → Providers → OpenAI API: the state of the Codex provider. One key (the shared
// openai_api_key of openai-api), the Codex install in the agent-SDK store,
// and the bridge-chats flag. Never returns the key itself.

import { OPENAI_CODEX_CODES, OPENAI_CODEX_SDK_ID, OPENAI_CODEX_WORKER_KIND } from '../../shared/openai-codex.mjs';
import { openAIBridgeChatsEnabled } from '../../shared/openai-bridge-chats.mjs';
import { findReadyAgentSdkDir } from '../services/agent-sdk-paths.mjs';
import { resolveCodexBinary } from './codex-binary.mjs';
import { openAICodexLaunchSettings } from './codex-worker-launch.mjs';

// The prefix of OPENAI_CODEX_DISABLED_MESSAGE, the launch's refusal.
export const OPENAI_CODEX_DISABLED_CODE = `${OPENAI_CODEX_WORKER_KIND}-disabled`;

/**
 * @returns {{ keyConfigured: boolean, enabled: boolean, baseUrl: string,
 *   install: { installed: boolean, verified: boolean, code: string|null, message: string|null },
 *   ready: boolean, code: string|null, bridgeChats: boolean }}
 */
export function describeOpenAICodexState({
  readSetting = () => '',
  findSdkDir = () => findReadyAgentSdkDir(OPENAI_CODEX_SDK_ID),
  resolveBinary = (storeDir) => resolveCodexBinary({ storeDir }),
} = {}) {
  const settings = openAICodexLaunchSettings(readSetting);
  const install = describeCodexInstall({ findSdkDir, resolveBinary });
  // The order a send would refuse in: key first, then the switch, then the install.
  const code = !settings.configured ? OPENAI_CODEX_CODES.keyMissing
    : !settings.enabled ? OPENAI_CODEX_DISABLED_CODE
      : install.code;
  return {
    keyConfigured: settings.configured,
    enabled: settings.enabled,
    baseUrl: settings.baseUrl,
    install,
    ready: !code,
    code: code || null,
    bridgeChats: openAIBridgeChatsEnabled(readSetting),
  };
}

/** The Codex install in the agent-SDK store: `{ installed, verified, code, message }` (openai-codex and codex-plan). */
export function describeCodexInstall({
  findSdkDir = () => findReadyAgentSdkDir(OPENAI_CODEX_SDK_ID),
  resolveBinary = (storeDir) => resolveCodexBinary({ storeDir }),
} = {}) {
  let storeDir = null;
  try { storeDir = findSdkDir() || null; } catch { storeDir = null; }
  let binary;
  try {
    binary = resolveBinary(storeDir);
  } catch (error) {
    binary = { ok: false, code: OPENAI_CODEX_CODES.hash, message: String(error?.message || error) };
  }
  return binary?.ok
    ? { installed: true, verified: true, code: null, message: null }
    : { installed: !!storeDir, verified: false, code: binary?.code || OPENAI_CODEX_CODES.sdkMissing, message: binary?.message || null, ...(binary?.reasonCode ? { reasonCode: binary.reasonCode } : {}) };
}
