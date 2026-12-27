/**
 * The bridge providers of the relay (OpenAI API `openai-api`, Gemini): their
 * one settings service (model-bridge-settings-service.mjs), built once at the
 * relay's start, with the saves noted for the worker-post redaction, and what
 * the runtime hands its other services: each provider's settings, the worker
 * kinds switched on, and the agent SDKs a switch needs, installed when it goes on.
 *
 * A provider-neutral module: a new bridge provider is a row in
 * shared/model-bridge-providers.mjs, not a branch here.
 */

import { MODEL_BRIDGE_PROVIDER_TYPES, modelBridgeKeyWorkerKinds } from '../../shared/model-bridge-providers.mjs';
import { OPENAI_CODEX_PROVIDER_ID } from '../../shared/openai-codex.mjs';
import { createModelBridgeSettingsService } from './model-bridge-settings-service.mjs';
import { agentSdksForWorkerKind } from './session-worker-launch-service.mjs';

/**
 * @param {object} deps
 * @param {(key: string) => string} deps.readAppSettingValue
 * @param {object} deps.stmts the relay's prepared statements (upsertAppSetting, deleteAppSetting)
 * @param {object} deps.workerPostRedaction the relay's one worker-post redaction (noteSavedSetting)
 * @param {(sdk: string, reason: string) => void} [deps.installAgentSdk] the background install of a provider's SDKs
 */
export function createModelBridgeProviders({ readAppSettingValue, stmts, workerPostRedaction, installAgentSdk = () => {} }) {
  const modelBridgeSettingsService = createModelBridgeSettingsService({
    readSetting: readAppSettingValue,
    writeSetting: (key, value) => {
      stmts.upsertAppSetting.run(key, String(value), new Date().toISOString());
      workerPostRedaction?.noteSavedSetting?.(key, value);
    },
    deleteSetting: (key) => stmts.deleteAppSetting.run(key),
  });

  function getModelBridgeSettings(kind) {
    return modelBridgeSettingsService.getSettings(kind);
  }

  /** The bridge providers switched on. */
  function enabledModelBridgeProviders() {
    return MODEL_BRIDGE_PROVIDER_TYPES.filter((kind) => {
      try { return getModelBridgeSettings(kind)?.enabled === true; } catch { return false; }
    });
  }

  /**
   * The worker kinds whose switch is on: a provider's own kind with its
   * switch, a kind its key also runs with that kind's own switch
   * (openai-codex: openai_codex_enabled, settings service).
   */
  function switchedOnWorkerKinds() {
    return MODEL_BRIDGE_PROVIDER_TYPES.flatMap((kind) => {
      let settings = null;
      try { settings = getModelBridgeSettings(kind); } catch { return []; }
      return modelBridgeKeyWorkerKinds(kind).filter((workerKind) => (
        workerKind === OPENAI_CODEX_PROVIDER_ID ? settings?.codexEnabled === true : settings?.enabled === true
      ));
    });
  }

  /**
   * Runs `change` (a save or a switch) and installs, in the background, the
   * SDKs of every worker kind it switched on. A key save alone switches
   * nothing on, so it downloads nothing. `switchedOn`: the worker kinds of a
   * provider that is no bridge row (codex-plan) that are on, besides the bridges'.
   */
  function installForSwitchesTurnedOn(change, reason, switchedOn = () => []) {
    const kindsOn = () => [...switchedOnWorkerKinds(), ...switchedOn()];
    let before = null;
    try { before = new Set(kindsOn()); } catch { before = null; }
    const result = change();
    try {
      if (before && result?.ok !== false) {
        const sdks = new Set(kindsOn().filter((workerKind) => !before.has(workerKind)).flatMap((workerKind) => agentSdksForWorkerKind(workerKind)));
        for (const sdk of sdks) installAgentSdk(sdk, reason);
      }
    } catch {}
    return result;
  }

  /**
   * A provider object whose setEnabled installs the SDKs of what it switches
   * on; `switchedOn` as for installForSwitchesTurnedOn.
   */
  function withSwitchInstall(provider, reason, { switchedOn = () => [] } = {}) {
    if (typeof provider?.setEnabled !== 'function') return provider;
    return { ...provider, setEnabled: (...args) => installForSwitchesTurnedOn(() => provider.setEnabled(...args), reason, switchedOn) };
  }

  /** The settings service for the routes: a save that turns a switch on installs that kind's SDKs. */
  const settingsServiceForRoutes = Object.assign(Object.create(modelBridgeSettingsService), {
    update: (kind, ...rest) => installForSwitchesTurnedOn(() => modelBridgeSettingsService.update(kind, ...rest), `${kind} switched on`),
  });

  return { modelBridgeSettingsService, settingsServiceForRoutes, getModelBridgeSettings, enabledModelBridgeProviders, switchedOnWorkerKinds, installForSwitchesTurnedOn, withSwitchInstall };
}
