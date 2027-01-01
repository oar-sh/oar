/**
 * The relay's app settings kept in the app_settings table: the turn ceiling,
 * how long sub-agent records keep their tool inputs and output, what a shared
 * conversation shows of the host's paths, and the app name.
 *
 * createAppSettings(deps) binds the relay's settings reader and statements,
 * reading deps at each call. The record retention sweep and the remote relay
 * registry are built later in the relay's start, so they come as getters,
 * called at each use. It keeps no state of its own: the table is the only copy.
 */

import {
  SHARE_PATH_PRIVACY_SETTING_KEY,
  parseSharePathPrivacyUpdate,
  readSharePathPrivacySetting,
} from '../../shared/share-path-privacy.mjs';
import {
  SUBAGENT_RECORD_RETENTION_SETTING_KEY,
  parseSubagentRecordRetentionUpdate,
  readSubagentRecordRetentionSetting,
} from '../../shared/subagent-record-retention.mjs';
import { normalizePwaAppName, readPwaAppNameSetting } from '../../shared/pwa-app-name.mjs';
import { parseTurnCeilingUpdate, readTurnCeilingSetting } from '../../shared/turn-ceiling.mjs';
import { UI_LOCALE_LAST_SETTING_KEY, normalizeUiLocale } from '../i18n.mjs';

const TURN_CEILING_SETTING_KEY = 'turn_ceiling_minutes';
const PWA_APP_NAME_SETTING_KEY = 'pwa_app_name';

/**
 * @param {object} deps
 * @param {(key: string) => string} deps.readAppSettingValue
 * @param {object} deps.stmts the relay's prepared statements
 * @param {() => object|null} deps.getSubagentRecordRetention the relay's one record retention sweep, once built
 * @param {() => object} deps.getRemoteRelayRegistry the relay's one remote relay registry, once built
 */
export function createAppSettings(deps) {
  function getTurnCeilingMinutes() {
    const { readAppSettingValue } = deps;
    return readTurnCeilingSetting(readAppSettingValue(TURN_CEILING_SETTING_KEY));
  }

  function setTurnCeilingMinutes(value) {
    const { stmts } = deps;
    if (typeof stmts?.upsertAppSetting?.run !== 'function') {
      return { ok: false, error: 'Turn ceiling settings are unavailable' };
    }
    const parsed = parseTurnCeilingUpdate(value);
    if (!parsed.ok) return parsed;
    stmts.upsertAppSetting.run(TURN_CEILING_SETTING_KEY, String(parsed.minutes), new Date().toISOString());
    return { ok: true, ceilingMinutes: parsed.minutes };
  }

  function getSubagentRecordRetentionDays() {
    const { readAppSettingValue } = deps;
    return readSubagentRecordRetentionSetting(readAppSettingValue(SUBAGENT_RECORD_RETENTION_SETTING_KEY));
  }

  function setSubagentRecordRetentionDays(value) {
    const { stmts, getSubagentRecordRetention } = deps;
    if (typeof stmts?.upsertAppSetting?.run !== 'function') {
      return { ok: false, error: 'Sub-agent record settings are unavailable' };
    }
    const parsed = parseSubagentRecordRetentionUpdate(value);
    if (!parsed.ok) return parsed;
    stmts.upsertAppSetting.run(SUBAGENT_RECORD_RETENTION_SETTING_KEY, String(parsed.days), new Date().toISOString());
    // A shorter period takes effect now, not at the next daily sweep.
    getSubagentRecordRetention()?.scheduleSweep(5_000);
    return { ok: true, retentionDays: parsed.days };
  }

  function getSharePathPrivacyMode() {
    const { readAppSettingValue } = deps;
    return readSharePathPrivacySetting(readAppSettingValue(SHARE_PATH_PRIVACY_SETTING_KEY));
  }

  function setSharePathPrivacyMode(value) {
    const { stmts } = deps;
    if (typeof stmts?.upsertAppSetting?.run !== 'function') {
      return { ok: false, error: 'Path privacy settings are unavailable' };
    }
    const parsed = parseSharePathPrivacyUpdate(value);
    if (!parsed.ok) return parsed;
    stmts.upsertAppSetting.run(SHARE_PATH_PRIVACY_SETTING_KEY, parsed.mode, new Date().toISOString());
    return { ok: true, mode: parsed.mode };
  }

  /** '' means "no custom name": the manifest falls back to the template default. */
  function getPwaAppName() {
    const { readAppSettingValue } = deps;
    return readPwaAppNameSetting(readAppSettingValue(PWA_APP_NAME_SETTING_KEY));
  }

  function setPwaAppName(rawValue) {
    const { stmts, getRemoteRelayRegistry } = deps;
    if (typeof stmts?.upsertAppSetting?.run !== 'function' || typeof stmts?.deleteAppSetting?.run !== 'function') {
      // status carries the intended HTTP mapping so the route never has to key
      // off the error text (a reworded message must not turn 500s into 400s).
      return { ok: false, status: 500, error: 'App name settings are unavailable' };
    }
    const normalized = normalizePwaAppName(rawValue);
    if (!normalized.ok) return normalized;
    if (normalized.value) {
      stmts.upsertAppSetting.run(PWA_APP_NAME_SETTING_KEY, normalized.value, new Date().toISOString());
    } else {
      stmts.deleteAppSetting.run(PWA_APP_NAME_SETTING_KEY);
    }
    // Settings open on another device show the new name (Settings › Relays).
    try { getRemoteRelayRegistry().notifySelfChanged(); } catch {}
    return { ok: true, appName: normalized.value };
  }

  /** The last active device's locale, or '' when no device told one yet. */
  function getUiLocaleLast() {
    return normalizeUiLocale(deps.readAppSettingValue(UI_LOCALE_LAST_SETTING_KEY));
  }

  /**
   * Stores the last active device's locale. With that device's `deviceId`,
   * its push subscriptions take the locale too (deps.onDeviceUiLocale).
   */
  function setUiLocaleLast(rawValue, { deviceId = '' } = {}) {
    const { stmts } = deps;
    if (typeof stmts?.upsertAppSetting?.run !== 'function') {
      return { ok: false, status: 500, error: 'Locale settings are unavailable' };
    }
    const locale = normalizeUiLocale(rawValue);
    if (!locale) return { ok: false, status: 400, error: 'locale must be one of the supported locales' };
    if (getUiLocaleLast() !== locale) stmts.upsertAppSetting.run(UI_LOCALE_LAST_SETTING_KEY, locale, new Date().toISOString());
    const device = String(deviceId ?? '').trim().slice(0, 200);
    if (device && typeof deps.onDeviceUiLocale === 'function') {
      try { deps.onDeviceUiLocale(device, locale); } catch {}
    }
    return { ok: true, locale };
  }

  return {
    getTurnCeilingMinutes,
    setTurnCeilingMinutes,
    getSubagentRecordRetentionDays,
    setSubagentRecordRetentionDays,
    getSharePathPrivacyMode,
    setSharePathPrivacyMode,
    getPwaAppName,
    setPwaAppName,
    getUiLocaleLast,
    setUiLocaleLast,
  };
}
