// The agent SDKs whose providers are in use (agent-sdk-store.mjs reconcile):
// a provider that is enabled or logged in, or that has a conversation that is
// not archived, keeps every SDK its worker kind runs on
// (agentSdksForWorkerKind); koffi wherever the store supports it.

import { agentSdksForWorkerKind } from './session-worker-launch-service.mjs';

/**
 * @param {object} deps
 * @param {() => string[]} deps.enabledProviders provider ids switched on or logged in
 * @param {() => string[]} deps.conversationProviders provider ids of the conversations not archived
 * @param {(line: string) => void} [deps.warn]
 */
export function createAgentSdksInUse({ enabledProviders, conversationProviders, warn = () => {} }) {
  return function agentSdksInUse() {
    const inUse = new Set(['koffi']);
    const add = (provider) => {
      for (const sdk of agentSdksForWorkerKind(String(provider || '').trim().toLowerCase())) inUse.add(sdk);
    };
    try {
      for (const provider of enabledProviders()) add(provider);
      for (const provider of conversationProviders()) add(provider);
    } catch (error) {
      warn(`[agent-sdk] could not tell which providers are in use: ${error?.message || error}`);
    }
    return [...inUse];
  };
}
