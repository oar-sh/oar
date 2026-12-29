/**
 * The storage hold, as the running relay wires it: what the relay refuses
 * while its disk does not take writes, what it keeps doing, and how it
 * comes back.
 *
 * createStorageHold() puts storage-health-service.mjs on the relay's
 * database handle and gives the runtime one object:
 * - isHeld(): the predicate every part that must stop reads (the queue, the
 *   sweeps, schedules, the event flush, relay delivery);
 * - refuseNewWork: the Express middleware that answers new work with 503
 *   RELAY_STORAGE_HOLD (prompts, new sessions, uploads, pipeline starts,
 *   remote asks and subscriptions, the queue's dequeue, requeue and
 *   refusal), while reads, answers, sign-in, stop and cancel go on, with
 *   the check route behind "Check now and resume"; sign-in runs first, and
 *   the 503 says only "on hold" (the cause and the folder go to the log);
 * - storageErrorMiddleware: any route whose write meets a storage error
 *   answers 503 with retryAfter (a worker keeps its result and posts again);
 * - guard(name, fn): a timer body that waits while held and never ends the
 *   process with its throw;
 * - the check route (POST /api/relay/storage-hold/check, the "Check now and
 *   resume" button) and the resume order (startWith), which ends in the
 *   announcement (storage-hold-signals.mjs: socket event, push, relay event),
 *   told on entering the hold as well;
 * - the last-resort net: once the relay listens (armNet), an uncaught
 *   storage error enters the hold instead of ending the process; before that
 *   it stops the start (one log line, exit 78). Any other still exits 1.
 *
 * The hold is kept in memory only: the database may not take a write.
 * Event triggers still write a run row while held; the row starts on poke.
 *
 * The maintenance hold (relay-maintenance-hold.mjs) lives here too, as
 * `maintenance`: the runtime's other reason to start nothing new. It refuses
 * no request; holdsNewWork() (schedules) and holdsRun(runId) (pipeline runs,
 * but the holder's own) read both holds, and its end runs the schedules, the
 * pipeline runs and the queue again. Its routes are mounted with the check
 * route (routes/relay-maintenance-hold-routes.mjs).
 */
import { registerRelayMaintenanceHoldRoutes } from '../routes/relay-maintenance-hold-routes.mjs';
import { STORAGE_HOLD_CODE, registerStorageHoldRoutes } from '../routes/storage-hold-routes.mjs';
import { MAINTENANCE_HOLD_SOCKET_EVENT, createRelayMaintenanceHold } from './relay-maintenance-hold.mjs';
import { createStorageHealthService, isStorageError, setStorageErrorHandler, watchedFreeBytes, watchedSpace } from './storage-health-service.mjs';
import { createStorageHoldSignals } from './storage-hold-signals.mjs';

export { STORAGE_HOLD_CHECK_PATH, STORAGE_HOLD_CODE } from '../routes/storage-hold-routes.mjs';
export const STORAGE_HOLD_RETRY_AFTER_S = 30;
const GUARD_LOG_EVERY_MS = 60_000;

// New work: refused while held; reads and answers go on. The queue's own
// moves are here too: no row is handed out, requeued or failed while held.
const NEW_WORK_ROUTES = [
  ['POST', /^\/api\/message$/],
  ['POST', /^\/api\/conversation\/bootstrap$/],
  ['POST', /^\/api\/conversation\/[^/]+\/compact$/],
  ['POST', /^\/api\/(?:upload|drives\/upload|repo\/upload)$/],
  ['POST', /^\/api\/continuation-turn$/],
  ['POST', /^\/api\/relay-asks\/remote\/ask$/],
  ['POST', /^\/api\/relay-events\/remote\/subscribe$/],
  ['POST', /^\/api\/pipelines\/[^/]+\/runs(?:\/[^/]+\/start)?$/],
  ['POST', /^\/api\/pipelines\/hooks\/[^/]+$/],
  ['POST', /^\/api\/telegram\/[^/]+\/webhook$/],
  ['POST', /^\/api\/openai\/images\/generate$/],
  ['POST', /^\/api\/image-operations\/[^/]+\/execute$/],
  ['GET', /^\/api\/pending$/],
  ['POST', /^\/api\/(?:requeue|refuse)$/],
];
// relay_tool actions that start work here (or a schedule, an ask, a
// subscription this relay would have to keep).
const NEW_WORK_TOOL_ACTIONS = new Set(['send', 'create_session', 'run_pipeline', 'ask', 'subscribe', 'schedule']);
const TOOL_PATH = '/api/remote-relays/tool';
// A paired relay's pipeline call: like the local routes, only a run start is
// refused; its reads, edits, stops and step results go on.
const PIPELINE_PEER_PATH = '/api/remote-pipelines/call';
// Routes without sign-in (their own secret in the path): refused before it.
const PUBLIC_NEW_WORK_ROUTES = [/^\/api\/pipelines\/hooks\/[^/]+$/, /^\/api\/telegram\/[^/]+\/webhook$/];

/** Whether `req` (method, path, body) asks for new work the hold refuses. */
export function isNewWorkRequest(req) {
  const method = String(req?.method || '').toUpperCase();
  const requestPath = String(req?.path || '').replace(/\/+$/, '') || '/';
  if (method === 'POST' && requestPath === TOOL_PATH) return NEW_WORK_TOOL_ACTIONS.has(String(req?.body?.action || '').trim());
  if (method === 'POST' && requestPath === PIPELINE_PEER_PATH) return String(req?.body?.action || '').trim() === 'run_pipeline';
  // A billing switch that carries a message queues it in the same write.
  if (method === 'POST' && /^\/api\/conversation\/[^/]+\/billing$/.test(requestPath)) return Boolean(req?.body?.message);
  return NEW_WORK_ROUTES.some(([m, pattern]) => m === method && pattern.test(requestPath));
}

const HOLD_MESSAGE = 'The relay\'s storage is on hold: nothing new is accepted; reading works. Try again after the relay resumes.';

/** The 503 every refusal of the hold answers: no cause, no folder (those are in the log and /api/status). */
export function sendStorageHold(res, { retryAfter = STORAGE_HOLD_RETRY_AFTER_S } = {}) {
  res.setHeader?.('Retry-After', String(retryAfter));
  res.setHeader?.('Cache-Control', 'no-store');
  res.setHeader?.('X-Content-Type-Options', 'nosniff');
  return res.status(503).json({ error: STORAGE_HOLD_CODE, code: STORAGE_HOLD_CODE, message: HOLD_MESSAGE, retryAfter });
}

/**
 * @param {object} options
 * @param {object} options.db the guarded handle openRelayDatabase returned
 * @param {string} options.dataDir the folder of the database
 * @param {object} [options.processImpl] the process the net goes on (null: none)
 * @param {(code: number) => void} [options.exit]
 * @param {() => void} [options.release] what a stopped start lets go (the single-relay lock)
 * @param {number} [options.stopCode] the exit code of a stopped start
 * @param {object} [options.health] options handed to createStorageHealthService (tests)
 * @param {object} [options.maintenance] options handed to createRelayMaintenanceHold (tests)
 */
export function createStorageHold({
  db,
  dataDir,
  logger = console,
  clock = Date.now,
  processImpl = process,
  exit = (code) => process.exit(code),
  writeStderr = (text) => process.stderr.write(text),
  release: releaseOnStop = () => {},
  stopCode = 78,
  health = {},
  maintenance: maintenanceOptions = {},
} = {}) {
  let resumeSteps = null;
  let signalEmit = null;
  let resumeWaiting = null;
  const service = createStorageHealthService({
    dataDir,
    getDb: () => db,
    logger,
    clock,
    ...health,
    // Told at once (banner, push, relay event: storage-hold-signals.mjs); a
    // hold entered before startWith (the preflight) is told there.
    onEnter: (hold) => {
      if (resumeSteps) runStep('entered', hold);
      health.onEnter?.(hold);
    },
    onResume: (info) => {
      if (resumeSteps) runResume(info);
      else resumeWaiting = info;
      health.onResume?.(info);
    },
  });
  if (db) setStorageErrorHandler(db, (error, where) => service.noteError(error, where));

  const isHeld = () => service.held;
  const state = () => service.state();
  const maintenance = createRelayMaintenanceHold({ db, clock, logger, ...maintenanceOptions });
  // Every change goes to the pages (the banner); the hold's end starts what waited.
  maintenance.onChange((change) => {
    try { signalEmit?.(MAINTENANCE_HOLD_SOCKET_EVENT, { held: change.held, hold: change.hold }); } catch {}
    if (!change.released || service.held) return;
    for (const name of ['tickSchedules', 'pokePipelines', 'wakeQueue']) runStep(name, { maintenance: true });
  });

  // (1) the deferred stale-turn recovery, (2) the event flush, (3)
  // schedules, (4) the pipeline runs, (5) the queue, (6) the announcement.
  // Each step on its own: a failing one does not keep the next from running.
  const RESUME_ORDER = ['recover', 'flushEvents', 'tickSchedules', 'pokePipelines', 'wakeQueue', 'announce'];
  function runStep(name, info) {
    const step = resumeSteps?.[name];
    if (typeof step !== 'function') return;
    const warn = (error) => logger?.warn?.(`[storage-hold] ${name === 'entered' ? 'step' : 'resume step'} ${name} failed: ${error?.message || error}`);
    try {
      const result = step(info);
      if (result && typeof result.catch === 'function') result.catch(warn);
    } catch (error) {
      warn(error);
    }
  }
  function runResume(info) {
    for (const name of RESUME_ORDER) runStep(name, info);
  }

  /**
   * Starts the free-space check and keeps the runtime's steps (the resume
   * order, and `entered` for a hold entered from now on); a hold entered
   * before (a held boot) is told now, a resume that came before runs now.
   * `signals` ({ emit, push, relayEvents }) makes storage-hold-signals.mjs's
   * `entered` and `announce` (the banner, the push, the relay event).
   */
  function startWith(steps, signals = null) {
    service.start();
    const told = signals ? createStorageHoldSignals({ ...signals, freeBytes: () => watchedFreeBytes(dataDir, health.fsImpl), clock, logger }).steps : {};
    resumeSteps = (steps || signals) ? { ...told, ...(steps || {}) } : null;
    signalEmit = typeof signals?.emit === 'function' ? signals.emit : null;
    if (resumeSteps && service.held) runStep('entered', service.state());
    if (resumeSteps && resumeWaiting) {
      const info = resumeWaiting;
      resumeWaiting = null;
      runResume(info);
    }
  }

  const lastLogAt = new Map();
  function logOnce(name, error) {
    const at = clock();
    if (at - (lastLogAt.get(name) ?? -Infinity) < GUARD_LOG_EVERY_MS) return;
    lastLogAt.set(name, at);
    logger?.warn?.(`[storage-hold] ${name} failed: ${error?.message || error}`);
  }
  function caught(name, error) {
    if (isStorageError(error)) service.noteError(error, name);
    else logOnce(name, error);
  }

  /**
   * A timer body: returns at once while held; a throw (or a rejection) is
   * noted when it is a storage error, else logged once a minute, and never
   * ends the process.
   */
  function guard(name, fn) {
    return function guardedTick(...args) {
      if (service.held) return undefined;
      try {
        const result = fn.apply(this, args);
        if (result && typeof result.then === 'function') return result.catch((error) => { caught(name, error); });
        return result;
      } catch (error) {
        caught(name, error);
        return undefined;
      }
    };
  }

  // Before every route; a refusal signs in first (`auth`), so who is not
  // signed in hears 401 as always and never that the relay is on hold.
  function refuseNewWork(req, res, next, auth = null) {
    if (!service.held || !isNewWorkRequest(req)) return next();
    const requestPath = String(req?.path || '').replace(/\/+$/, '');
    if (!auth || PUBLIC_NEW_WORK_ROUTES.some((pattern) => pattern.test(requestPath))) return sendStorageHold(res);
    return auth(req, res, () => sendStorageHold(res));
  }

  // After the routes: a write that met a storage error answers 503 with
  // retryAfter instead of a 500 (the worker posts its result again).
  function storageErrorMiddleware(error, req, res, next) {
    if (!isStorageError(error)) return next(error);
    service.noteError(error, `${req?.method || ''} ${req?.path || ''}`.trim());
    if (res.headersSent) return next(error);
    return sendStorageHold(res);
  }

  /** The middleware before every route, and the check route (routes/storage-hold-routes.mjs). */
  function mount(app, { auth, shutdown = null }) {
    app.use(function refuseNewWorkSignedIn(req, res, next) { return refuseNewWork(req, res, next, auth); });
    registerStorageHoldRoutes(app, { auth, storageHold: { isHeld, state, checkNow: () => service.checkNow() } });
    // The reboot action ends the runtime through `shutdown` (the runtime's clean, recorded exit).
    maintenance.setShutdown(shutdown);
    // An agent's reboot call counts only for the run its session is a step of.
    const runsOfSession = (conversationId) => db.prepare('SELECT DISTINCT run_id FROM pipeline_steps WHERE conversation_id = ?').all(conversationId).map((row) => row.run_id);
    registerRelayMaintenanceHoldRoutes(app, { auth, hold: maintenance, runsOfSession });
  }

  /**
   * A storage error while the schema or the backup is written stops the
   * start (exit 78): a hold cannot serve from a half-migrated schema.
   * Returns false (and does nothing) for any other error.
   */
  function stopStartOnStorageError(error, where, { release = releaseOnStop, code = stopCode } = {}) {
    if (!isStorageError(error)) return false;
    // The data folder's volume, or tmp/'s when a link there leads to one with less room.
    const { freeBytes: free, dir } = watchedSpace(dataDir, health.fsImpl);
    logger?.error?.(`[storage-hold] Not starting: ${where} failed with ${error.code} (${free == null ? 'free space unknown' : `${Math.floor(free / (1024 * 1024))} MB free`} on the volume of ${dir}). Free space there and start the relay again.`);
    try { release(); } catch {}
    exit(code);
    return true;
  }

  // The last-resort net. An unhandled rejection reaches it
  // too: Node raises it as an uncaught exception (origin unhandledRejection).
  // Until armNet() (the relay listens) a storage error stops the start: a
  // relay that never listens must not wait on hold.
  let armed = false;
  function onUncaught(error, origin) {
    if (isStorageError(error)) {
      if (armed) service.noteError(error, origin || 'uncaughtException');
      else stopStartOnStorageError(error, `the start (${origin || 'uncaughtException'})`);
      return;
    }
    try { writeStderr(`${origin || 'uncaughtException'}: ${error?.stack || error}\n`); } catch {}
    exit(1);
  }
  processImpl?.on?.('uncaughtException', onUncaught);

  return {
    service,
    isHeld,
    state,
    noteError: (error, where) => service.noteError(error, where),
    preflight: () => service.preflight(),
    maintenance,
    /** Either hold: nothing new starts (schedules). */
    holdsNewWork: () => service.held || maintenance.isHeld(),
    /** Whether `runId` may not start a step now: the storage hold, or the maintenance hold of another run. */
    holdsRun: (runId) => service.held || (runId !== undefined && maintenance.blocks(runId)),
    stop: () => {
      maintenance.stop();
      service.stop();
      processImpl?.off?.('uncaughtException', onUncaught);
    },
    armNet: () => { armed = true; },
    guard,
    refuseNewWork,
    storageErrorMiddleware,
    mount,
    startWith,
    stopStartOnStorageError,
  };
}
