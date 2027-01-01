'use strict';

// Six of the relay's own settings in app_settings, read and written for
// their Settings routes (routes/settings-routes.mjs) and the services that
// follow them (idle_worker_stop_hours and worker_stop_grace_ms are at the end):
//
//   - background_task_timeout_minutes: when a background task is stopped;
//   - the task stall minutes: when the panel marks a background task quiet;
//   - restart_resume_notes: "After a relay restart, tell interrupted sessions
//     to carry on" (off by default; restart-resume-service.mjs);
//   - project_new_items: whether a new milestone or slice goes to the
//     bottom (default) or the top of its list (project-placement.mjs).
//
// `getStmts()` is read at each call: the prepared statements are made after
// the runtime builds these accessors.

import {
  parseBackgroundTaskTimeoutUpdate,
  readBackgroundTaskTimeoutSetting,
} from '../../shared/background-task-timeout.mjs';
import {
  TASK_STALL_MINUTES_SETTING_KEY,
  parseTaskStallMinutesUpdate,
  readTaskStallMinutesSetting,
} from '../../shared/task-output-text.mjs';
import {
  RESTART_RESUME_SETTING_KEY,
  parseRestartResumeUpdate,
  readRestartResumeSetting,
} from './restart-resume-service.mjs';
import {
  PROJECT_PLACEMENT_SETTING_KEY,
  parseProjectPlacementUpdate,
  readProjectPlacement,
} from './project-placement.mjs';
import {
  IDLE_WORKER_STOP_SETTING_KEY,
  parseIdleWorkerStopHoursUpdate,
  readIdleWorkerStopHoursSetting,
} from '../public/app/idle-worker-stop-setting.mjs';
import {
  WORKER_STOP_GRACE_SETTING_KEY,
  parseWorkerStopGraceUpdate,
  readWorkerStopGraceSetting,
} from '../public/app/idle-worker-stop-setting.mjs';

export const BACKGROUND_TASK_TIMEOUT_SETTING_KEY = 'background_task_timeout_minutes';

/**
 * @param {object} deps
 * @param {(key: string) => string} deps.readSetting  the trimmed stored value, '' when none
 * @param {() => object} deps.getStmts  the runtime's prepared statements (upsertAppSetting)
 */
export function createRelaySettingAccessors({ readSetting, getStmts, nowIso = () => new Date().toISOString() } = {}) {
  function upsert() {
    const run = getStmts?.()?.upsertAppSetting?.run;
    return typeof run === 'function' ? run.bind(getStmts().upsertAppSetting) : null;
  }

  function getBackgroundTaskTimeoutMinutes() {
    return readBackgroundTaskTimeoutSetting(readSetting(BACKGROUND_TASK_TIMEOUT_SETTING_KEY));
  }

  function setBackgroundTaskTimeoutMinutes(value) {
    const write = upsert();
    if (!write) return { ok: false, error: 'Background task timeout settings are unavailable' };
    const parsed = parseBackgroundTaskTimeoutUpdate(value);
    if (!parsed.ok) return parsed;
    write(BACKGROUND_TASK_TIMEOUT_SETTING_KEY, String(parsed.minutes), nowIso());
    return { ok: true, timeoutMinutes: parsed.minutes };
  }

  // "Mark a background task as quiet after N minutes": the panel's stall hint.
  function getTaskStallMinutes() {
    return readTaskStallMinutesSetting(readSetting(TASK_STALL_MINUTES_SETTING_KEY));
  }

  function setTaskStallMinutes(value) {
    const write = upsert();
    if (!write) return { ok: false, error: 'Task stall settings are unavailable' };
    const parsed = parseTaskStallMinutesUpdate(value);
    if (!parsed.ok) return parsed;
    write(TASK_STALL_MINUTES_SETTING_KEY, String(parsed.minutes), nowIso());
    return { ok: true, minutes: parsed.minutes };
  }

  // "After a relay restart, tell interrupted sessions to carry on" (off by default).
  function getRestartResumeEnabled() {
    return readRestartResumeSetting(readSetting(RESTART_RESUME_SETTING_KEY));
  }

  function setRestartResumeEnabled(value) {
    const write = upsert();
    if (!write) return { ok: false, error: 'Restart settings are unavailable' };
    const parsed = parseRestartResumeUpdate(value);
    if (!parsed.ok) return parsed;
    write(RESTART_RESUME_SETTING_KEY, parsed.enabled ? '1' : '0', nowIso());
    return { ok: true, enabled: parsed.enabled };
  }

  // "Stop idle session workers after N hours" (0: Never, the default).
  function getIdleStopHours() {
    return readIdleWorkerStopHoursSetting(readSetting(IDLE_WORKER_STOP_SETTING_KEY));
  }

  function setIdleStopHours(value) {
    const write = upsert();
    if (!write) return { ok: false, error: 'Idle stop settings are unavailable' };
    const parsed = parseIdleWorkerStopHoursUpdate(value);
    if (!parsed.ok) return parsed;
    write(IDLE_WORKER_STOP_SETTING_KEY, String(parsed.hours), nowIso());
    return { ok: true, hours: parsed.hours };
  }

  // "Grace period when the relay stops a worker" (ms, 3000 by default).
  function getWorkerStopGraceMs() {
    return readWorkerStopGraceSetting(readSetting(WORKER_STOP_GRACE_SETTING_KEY));
  }

  function setWorkerStopGraceMs(value) {
    const write = upsert();
    if (!write) return { ok: false, error: 'Worker stop settings are unavailable' };
    const parsed = parseWorkerStopGraceUpdate(value);
    if (!parsed.ok) return parsed;
    write(WORKER_STOP_GRACE_SETTING_KEY, String(parsed.ms), nowIso());
    return { ok: true, ms: parsed.ms };
  }

  // Where a new milestone or slice goes: { milestones, slices }, each bottom or top;
  // and releaseOrder, how a project's page shows its release groups.
  function getProjectPlacement() {
    return readProjectPlacement(readSetting(PROJECT_PLACEMENT_SETTING_KEY));
  }

  function setProjectPlacement(value) {
    const write = upsert();
    if (!write) return { ok: false, error: 'Project settings are unavailable' };
    const parsed = parseProjectPlacementUpdate(value, getProjectPlacement());
    if (!parsed.ok) return parsed;
    write(PROJECT_PLACEMENT_SETTING_KEY, JSON.stringify(parsed.placement), nowIso());
    return { ok: true, placement: parsed.placement };
  }

  return {
    getBackgroundTaskTimeoutMinutes,
    setBackgroundTaskTimeoutMinutes,
    getTaskStallMinutes,
    setTaskStallMinutes,
    getRestartResumeEnabled,
    setRestartResumeEnabled,
    getProjectPlacement,
    setProjectPlacement,
    getIdleStopHours,
    setIdleStopHours,
    getWorkerStopGraceMs,
    setWorkerStopGraceMs,
  };
}
