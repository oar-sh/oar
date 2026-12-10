/**
 * The DeepSeek provider (`deepseek`) of the relay: its settings service (one
 * API key per relay, its models and endpoint), the balance read for Check
 * Usage, the import of DeepSeek's own usage export, and the attribution of a
 * DeepSeek session's commits.
 *
 * createDeepSeekProvider(deps) is called once, at the relay's start; the
 * runtime holds the instances it returns. It is a constructor: it hands each
 * service its collaborators at creation, as the services take them
 * (readAppSettingValue, stmts, db, workerPostRedaction and modelRefreshLedger
 * exist before the call). The attribution reads the folder override and the
 * workspace root through deps at each call.
 */

import { buildClaudeAttributionSettings, resolveClaudeAttributionMode } from '../../shared/claude-attribution.mjs';
import { deepseekModelLabel } from '../../shared/deepseek-models.mjs';
import { createDeepSeekBalanceService } from './deepseek-balance-service.mjs';
import { createDeepSeekSettingsService } from './deepseek-settings-service.mjs';
import { createDeepSeekUsageImportService } from './deepseek-usage-import.mjs';

/**
 * @param {object} deps
 * @param {(key: string) => string} deps.readAppSettingValue
 * @param {object} deps.stmts the relay's prepared statements
 * @param {object} deps.db the relay's database (the usage import's table)
 * @param {object} deps.workerPostRedaction the relay's one worker-post redaction (noteSavedSetting)
 * @param {object} deps.modelRefreshLedger the relay's one model refresh ledger
 * @param {(rootPath: string) => string|null} deps.workspaceRootAttributionMode a folder's attribution override
 * @param {() => string} deps.currentWorkspaceRootPath the relay's workspace root, read at each call
 */
export function createDeepSeekProvider(deps) {
  const { readAppSettingValue, stmts, db, workerPostRedaction, modelRefreshLedger } = deps;
  // DeepSeek: one API key per relay, its models and its endpoint. The key stays
  // in the settings table; GET routes answer `configured`, never the key.
  const deepseekSettingsService = createDeepSeekSettingsService({
    readSetting: readAppSettingValue,
    writeSetting: (key, value) => {
      stmts.upsertAppSetting.run(key, String(value), new Date().toISOString());
      workerPostRedaction.noteSavedSetting(key, value);
    },
    deleteSetting: (key) => stmts.deleteAppSetting.run(key),
    listProviderCandidates: () => stmts.listRuntimeSessionProviderCandidates?.all?.() || [],
    onModelsRefreshed: (result) => modelRefreshLedger.record('deepseek', result),
  });
  function getDeepSeekProviderSettings() {
    return deepseekSettingsService.getSettings();
  }
  // The DeepSeek balance for Check Usage: read with the saved key only while
  // DeepSeek is on, kept for a minute.
  const deepseekBalanceService = createDeepSeekBalanceService({ getSettings: getDeepSeekProviderSettings });
  // DeepSeek's own usage export, imported in Settings (or with
  // `npm run deepseek:import`): the usage card shows its figures for the days
  // it covers, for the saved key only, and the estimate after.
  const deepseekUsageImportService = createDeepSeekUsageImportService({
    db,
    getApiKey: () => getDeepSeekProviderSettings()?.apiKey || '',
  });

  /**
   * What a DeepSeek session's commits and PRs say: the DeepSeek tab's mode
   * (OAR or off), the folder override on top, the DeepSeek model's name in the
   * trailer. A folder set to vanilla gets OAR's: Claude Code's own lines would
   * credit Claude for DeepSeek's work.
   */
  function deepseekAttributionForConversation(conv, modelId) {
    const { workspaceRootAttributionMode, currentWorkspaceRootPath } = deps;
    const root = String(conv?.runtime_workspace_root_path || conv?.configured_workspace_root_path || '').trim()
      || currentWorkspaceRootPath();
    const resolved = resolveClaudeAttributionMode({
      providerMode: getDeepSeekProviderSettings().attribution,
      folderMode: workspaceRootAttributionMode(root),
    });
    return buildClaudeAttributionSettings({
      mode: resolved === 'vanilla' ? 'oar' : resolved,
      modelLabel: deepseekModelLabel(modelId),
    });
  }

  return {
    deepseekSettingsService,
    getDeepSeekProviderSettings,
    deepseekBalanceService,
    deepseekUsageImportService,
    deepseekAttributionForConversation,
  };
}
