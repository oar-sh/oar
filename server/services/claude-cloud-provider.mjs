/**
 * The Claude Cloud provider (`claude-cloud`) of the relay: its one
 * credentials reader, its one cloud client, and the settings, session and
 * repository services built on them.
 *
 * createClaudeCloudProvider(deps) is called once, at the relay's start; the
 * runtime holds the instances it returns. It is a constructor: it hands each
 * service its collaborators at creation, as the services take them
 * (claudeAuthService, getClaudeProviderSettings and stmts exist before the
 * call). Only emit is a closure the caller passes, since the socket server is
 * created later.
 */

import { createClaudeCloudClient } from '../../shared/claude-cloud/api-client.mjs';
import { resolveClaudeCloudBaseUrl } from '../../shared/claude-cloud/base-url.mjs';
import { createClaudeCloudCredentials } from '../../shared/claude-cloud/credentials.mjs';
import { createClaudeCloudRepoService, listRecentCloudSourcesFromStatements } from './claude-cloud-repo-service.mjs';
import { createClaudeCloudSessionService } from './claude-cloud-session-service.mjs';
import { createClaudeCloudSettingsService } from './claude-cloud-settings-service.mjs';

/**
 * @param {object} deps
 * @param {object} deps.stmts the relay's prepared statements
 * @param {(key: string) => string} deps.readAppSettingValue
 * @param {() => object} deps.getClaudeProviderSettings
 * @param {object} deps.claudeAuthService the relay's one `claude auth` owner
 * @param {(event: string, payload: object) => void} deps.emit to every socket
 */
export function createClaudeCloudProvider(deps) {
  const { stmts, readAppSettingValue, getClaudeProviderSettings, claudeAuthService, emit } = deps;
  // One credentials reader and one cloud client for the whole relay: the
  // settings tab (environments), and the archive of a deleted or archived
  // conversation's cloud session. The reader hands the Claude CLI's login to
  // the client only; nothing here stores, logs or forwards it, and the workers
  // read the credentials file themselves (the launch service hands a cloud
  // worker the login only where the relay itself runs on an environment token,
  // and then through the secret file, never a plain launch environment).
  // An expired login is nudged by letting the CLI look at its own status.
  const claudeCloudCredentials = createClaudeCloudCredentials({
    nudge: async () => { await claudeAuthService.getStatus({ force: true }); },
  });
  // The Anthropic API, unless OAR_CLAUDE_CLOUD_API_BASE_URL names a fake one on
  // this machine (tests): base-url.mjs ignores every host that is not loopback.
  const claudeCloudClient = createClaudeCloudClient({
    credentials: claudeCloudCredentials,
    baseUrl: resolveClaudeCloudBaseUrl(process.env),
  });
  const claudeCloudSettingsService = createClaudeCloudSettingsService({
    readSetting: readAppSettingValue,
    writeSetting: (key, value) => stmts.upsertAppSetting.run(key, String(value), new Date().toISOString()),
    deleteSetting: (key) => stmts.deleteAppSetting.run(key),
    getClaudeProviderSettings,
    claudeAuthService,
    credentials: claudeCloudCredentials,
    cloud: claudeCloudClient,
    emit,
  });
  function getClaudeCloudProviderSettings() {
    return claudeCloudSettingsService.getSettings();
  }
  const claudeCloudSessionService = createClaudeCloudSessionService({
    stmts,
    getCloudClient: () => claudeCloudClient,
    emit,
  });
  // The suggestions of the New Chat repository and branch fields: Anthropic's
  // list of what the Claude GitHub app can reach (while the provider is on),
  // the repositories of earlier cloud chats, and `git ls-remote` on the host.
  const claudeCloudRepoService = createClaudeCloudRepoService({
    cloud: claudeCloudClient,
    isEnabled: () => claudeCloudSettingsService.getSettings().enabled === true,
    listRecentCloudSources: () => listRecentCloudSourcesFromStatements(stmts),
  });
  return {
    claudeCloudCredentials,
    claudeCloudClient,
    claudeCloudSettingsService,
    getClaudeCloudProviderSettings,
    claudeCloudSessionService,
    claudeCloudRepoService,
  };
}
