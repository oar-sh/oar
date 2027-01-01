import test from 'node:test';
import assert from 'node:assert/strict';

import { BACKGROUND_TASK_TIMEOUT_SETTING_KEY, createRelaySettingAccessors } from './relay-setting-accessors.mjs';
import { RESTART_RESUME_SETTING_KEY } from './restart-resume-service.mjs';
import { TASK_STALL_MINUTES_SETTING_KEY } from '../../shared/task-output-text.mjs';
import { PROJECT_PLACEMENT_SETTING_KEY } from './project-placement.mjs';

function make({ withStatements = true } = {}) {
  const settings = new Map();
  const stmts = withStatements ? { upsertAppSetting: { run: (key, value, at) => settings.set(key, { value, at }) } } : {};
  const accessors = createRelaySettingAccessors({
    readSetting: (key) => String(settings.get(key)?.value ?? '').trim(),
    getStmts: () => stmts,
    nowIso: () => '2026-12-01T10:00:00.000Z',
  });
  return { settings, accessors };
}

test('restart resume: off unless switched on; stored as 1/0', () => {
  const { settings, accessors } = make();
  assert.equal(accessors.getRestartResumeEnabled(), false);
  assert.deepEqual(accessors.setRestartResumeEnabled(true), { ok: true, enabled: true });
  assert.deepEqual(settings.get(RESTART_RESUME_SETTING_KEY), { value: '1', at: '2026-12-01T10:00:00.000Z' });
  assert.equal(accessors.getRestartResumeEnabled(), true);
  assert.equal(accessors.setRestartResumeEnabled('yes').ok, false);
  accessors.setRestartResumeEnabled(false);
  assert.equal(settings.get(RESTART_RESUME_SETTING_KEY).value, '0');
});

test('background task timeout and task stall minutes round-trip; a bad value is refused', () => {
  const { settings, accessors } = make();
  const timeout = accessors.setBackgroundTaskTimeoutMinutes(45);
  assert.equal(timeout.ok, true);
  assert.equal(settings.get(BACKGROUND_TASK_TIMEOUT_SETTING_KEY).value, String(timeout.timeoutMinutes));
  assert.equal(accessors.getBackgroundTaskTimeoutMinutes(), timeout.timeoutMinutes);
  assert.equal(accessors.setBackgroundTaskTimeoutMinutes('soon').ok, false);
  const stall = accessors.setTaskStallMinutes(20);
  assert.equal(stall.ok, true);
  assert.equal(settings.get(TASK_STALL_MINUTES_SETTING_KEY).value, String(stall.minutes));
  assert.equal(accessors.getTaskStallMinutes(), stall.minutes);
  assert.equal(accessors.setTaskStallMinutes('x').ok, false);
});

test('project placement: bottom for both until set; one kind changes, the other stays; stored as JSON', () => {
  const { settings, accessors } = make();
  assert.deepEqual(accessors.getProjectPlacement(), { milestones: 'bottom', slices: 'bottom', releaseOrder: 'manual' });
  assert.deepEqual(accessors.setProjectPlacement({ milestones: 'top' }), { ok: true, placement: { milestones: 'top', slices: 'bottom', releaseOrder: 'manual' } });
  assert.deepEqual(JSON.parse(settings.get(PROJECT_PLACEMENT_SETTING_KEY).value), { milestones: 'top', slices: 'bottom', releaseOrder: 'manual' });
  accessors.setProjectPlacement({ slices: 'top' });
  assert.deepEqual(accessors.getProjectPlacement(), { milestones: 'top', slices: 'top', releaseOrder: 'manual' });
  assert.equal(accessors.setProjectPlacement({ slices: 'first' }).ok, false);
  accessors.setProjectPlacement({ releaseOrder: 'newest' });
  assert.deepEqual(accessors.getProjectPlacement(), { milestones: 'top', slices: 'top', releaseOrder: 'newest' });
});

test('without the statements every write says unavailable', () => {
  const { accessors } = make({ withStatements: false });
  assert.deepEqual(accessors.setRestartResumeEnabled(true), { ok: false, error: 'Restart settings are unavailable' });
  assert.equal(accessors.setTaskStallMinutes(5).ok, false);
  assert.equal(accessors.setBackgroundTaskTimeoutMinutes(5).ok, false);
  assert.deepEqual(accessors.setProjectPlacement({ milestones: 'top' }), { ok: false, error: 'Project settings are unavailable' });
});
