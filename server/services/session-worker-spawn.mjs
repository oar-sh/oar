/**
 * The launch of a session's worker: what the supervisor's spawnWorker runs.
 *
 * A live worker of the session is reused only by its identity; a process of
 * the session that is no session worker is stopped first. A test relay
 * launches nothing, and a Copilot chat gets no worker while Copilot is
 * switched off. Otherwise the session's launch environment with its agent
 * token, the agent SDK gate, and the launcher (session-worker-launch-service.mjs).
 *
 * createSessionWorkerSpawn(deps) is called once, at the relay's start; it
 * keeps no state and reads deps at each call. The process inspector, the
 * identity reader, the SDK gate and store, the worker scope and the
 * spawn-disabled deferral are the relay's one instance each, handed in.
 */

import { execFileSync, spawn } from 'child_process';

import { describeExecError, describeSpawnEnvironment } from '../../shared/windows-system-tools.mjs';
import { agentSdkDirEnvName } from '../agent-sdk-loader.mjs';
import { isCliSpawnDisabled, killTmuxSession, launchSessionCli, resolveWorkerKind } from './session-worker-launch-service.mjs';
import { identityOfListedWorker, judgeListedSessionProcess, stopLeftoverSessionProcess } from './session-worker-process-service.mjs';
import { stopSessionWorkerProcesses } from './session-worker-stop-service.mjs';

/**
 * @param {object} deps
 * @param {object} deps.sessionWorkerProcessInspector the relay's one process inspector
 * @param {Function} deps.readWorkerProcessIdentity the relay's one process identity reader
 * @param {(pid: number) => boolean} deps.isProcessAlive
 * @param {object} deps.sessionWorkerLaunchEnv the relay's one base launch environment
 * @param {() => string} deps.runtimeLogPrefix
 * @param {(sdkSessionId: string) => object} deps.deferLaunchWhileCliSpawnDisabled the relay's one deferral (it logs once per session)
 * @param {(sdkSessionId: string) => boolean} deps.failCopilotRowsWithoutLaunch
 * @param {(sdkSessionId: string) => string} deps.resolveLaunchWorkspaceRootForSession
 * @param {(sdkSessionId: string) => object} deps.buildSessionWorkerLaunchEnvWithAgentToken
 * @param {object} deps.agentSdkLaunchGate the relay's one agent SDK launch gate
 * @param {object} deps.agentSdkStore the relay's one agent SDK store (the lease)
 * @param {object} deps.workerScope the relay's one worker scope
 */
export function createSessionWorkerSpawn(deps) {
  return {
    spawnSessionWorkerCli: (targetSessionId, options) => spawnSessionWorkerCli(deps, targetSessionId, options),
  };
}

async function spawnSessionWorkerCli(deps, targetSessionId, { allowProcessReuse = true } = {}) {
  const { sessionWorkerProcessInspector, readWorkerProcessIdentity, isProcessAlive, sessionWorkerLaunchEnv, runtimeLogPrefix, deferLaunchWhileCliSpawnDisabled, failCopilotRowsWithoutLaunch, resolveLaunchWorkspaceRootForSession, buildSessionWorkerLaunchEnvWithAgentToken, agentSdkLaunchGate, agentSdkStore, workerScope } = deps;
  const normalizedTargetSessionId = String(targetSessionId || '').trim();
  if (!normalizedTargetSessionId) {
    throw new Error('missing-target-session-id');
  }
  // An unreadable process list must not stop every launch on the relay
  // (2026-10-01: a control byte in one command line did, for an hour).
  // The environment goes with the first report of a launch only; the pid poll
  // reads the list up to ten more times.
  let processListEnvironmentLogged = false;
  const warnProcessListUnreadable = (error) => {
    const environment = processListEnvironmentLogged ? '' : `; ${describeSpawnEnvironment(process.env)}`;
    processListEnvironmentLogged = true;
    console.warn(`${runtimeLogPrefix()}worker launcher: process list unreadable, launching session=${normalizedTargetSessionId.slice(0, 8)} without the reuse check: ${describeExecError(error)}${environment}`);
  };
  if (allowProcessReuse) {
    let liveWorker = null;
    try {
      // Fresh: a cached list can be from before a stop, and name the process
      // it ended (or the pid it had, handed to another process since).
      liveWorker = await sessionWorkerProcessInspector.findProcessForSessionAsync(normalizedTargetSessionId, { fresh: true });
    } catch (error) {
      warnProcessListUnreadable(error);
    }
    // The listed process can have ended since, and its pid gone to another
    // process: reused only while the process at the pid is the session's by
    // its identity (Windows: the row's start time; everywhere: a command line
    // that names the session), not merely while some process has the pid.
    // On Windows the fresh row is that identity; no second read.
    const liveIdentity = liveWorker?.processId
      ? await identityOfListedWorker(liveWorker, { platform: process.platform, identityOf: readWorkerProcessIdentity })
      : null;
    // Only a session worker is reused, of whatever kind. A Copilot CLI an
    // earlier version started for the session is stopped as the kill route
    // stops a session's processes, and the launch below starts its worker.
    const listed = liveWorker?.processId
      ? judgeListedSessionProcess({
        row: liveWorker,
        current: liveIdentity,
        sdkSessionId: normalizedTargetSessionId,
        isAlive: (pid) => isProcessAlive(pid),
      })
      : 'none';
    if (listed === 'leftover' && !isCliSpawnDisabled(sessionWorkerLaunchEnv)) {
      await stopLeftoverSessionProcess({
        sdkSessionId: normalizedTargetSessionId,
        stop: () => stopSessionWorkerProcesses({
          sdkSessionId: normalizedTargetSessionId,
          processInspector: sessionWorkerProcessInspector,
          isPidAliveImpl: isProcessAlive,
          killTmuxSessionImpl: killTmuxSession,
        }),
        log: (line) => console.warn(`${runtimeLogPrefix()}${line}`),
      });
    }
    if (listed === 'worker') {
      const workerId = `worker-${normalizedTargetSessionId.slice(0, 8)}`;
      console.log(`${runtimeLogPrefix()}worker launcher: reused ${workerId} session=${normalizedTargetSessionId.slice(0, 8)} pid=${liveWorker.processId}`);
      return { workerId, pid: liveWorker.processId };
    }
  }
  // A test relay launches nothing: deferred for good, so the turn stays
  // queued for a worker that reports by itself.
  if (isCliSpawnDisabled(sessionWorkerLaunchEnv)) return deferLaunchWhileCliSpawnDisabled(normalizedTargetSessionId);
  // Copilot switched off since a send or a prime checked: no Copilot worker, whoever asked; its rows fail with the switch's note.
  if (failCopilotRowsWithoutLaunch(normalizedTargetSessionId)) return { deferred: 'COPILOT_SWITCHED_OFF' };
  const resolvedWorkspaceRoot = resolveLaunchWorkspaceRootForSession(normalizedTargetSessionId);
  const workerLaunchEnv = buildSessionWorkerLaunchEnvWithAgentToken(normalizedTargetSessionId);
  // Synchronous: nothing between the gate and the launch can start a
  // second worker for the session.
  const agentSdks = typeof agentSdkLaunchGate.checkAll === 'function'
    ? agentSdkLaunchGate.checkAll(normalizedTargetSessionId, resolveWorkerKind(workerLaunchEnv))
    : (({ sdk, dir, deferred }) => (deferred ? { deferred } : { folders: dir ? [{ sdk, dir }] : [] }))(agentSdkLaunchGate.check(normalizedTargetSessionId, resolveWorkerKind(workerLaunchEnv)));
  if (agentSdks.deferred) return { deferred: agentSdks.deferred };
  for (const { sdk, dir } of agentSdks.folders) workerLaunchEnv[agentSdkDirEnvName(sdk)] = dir;
  const launched = await launchSessionCli({
    workerScope,
    targetSessionId: normalizedTargetSessionId,
    cwd: resolvedWorkspaceRoot,
    env: workerLaunchEnv,
    platform: process.platform,
    spawnImpl: spawn,
    execFileSyncImpl: execFileSync,
    processInspector: sessionWorkerProcessInspector,
    allowProcessReuse,
    readProcessIdentity: readWorkerProcessIdentity,
    onProcessListError: warnProcessListUnreadable,
    log: (message) => console.warn(`${runtimeLogPrefix()}${message}`),
  });
  const workerPid = Number.isInteger(Number(launched?.pid)) ? Number(launched.pid) : null;
  // The worker leases its folder when it loads the SDK; this covers the
  // seconds before, so no clean-up takes it in between.
  if (workerPid) for (const { dir } of agentSdks.folders) agentSdkStore.lease(dir, workerPid);
  const workerId = `worker-${normalizedTargetSessionId.slice(0, 8)}`;
  const launchMode = String(launched?.launchMode || 'detached').trim();
  const tmuxSessionName = String(launched?.tmuxSessionName || '').trim();
  // "spawned" used to be logged even when the launcher reused a live tmux pane,
  // which made spawn counts meaningless: a crash-looping session and a healthy
  // one produced the same line. Report what actually happened.
  const launchVerb = launched?.reused === true ? 'reused' : 'spawned';
  console.log(`${runtimeLogPrefix()}worker launcher: ${launchVerb} ${workerId} session=${normalizedTargetSessionId.slice(0, 8)} pid=${workerPid || 'none'} mode=${launchMode}${tmuxSessionName ? ` tmux=${tmuxSessionName}` : ''}`);
  return { workerId, pid: workerPid, reused: launched?.reused === true };
}
