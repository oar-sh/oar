/**
 * One `agy acp` process for one conversation: spawn (only after the launch
 * checks), initialize with the version gate, session/new or session/load with
 * the replay window, the permission requests, prompt, cancel and close.
 *
 * - Spawn: the host's resolveAgyLaunch runs here, for every agy process (a
 *   fresh start and a resume alike): it locates agy, checks its owner and
 *   permissions and its hash against the allow-list, and builds the args and
 *   the env. A refusal spawns nothing. The child is started only through the
 *   host's agyLaunchSpawn, which runs exactly that launch. No caller hands in
 *   a launch of its own.
 * - Every stderr line goes through scrubAgyText before it is logged.
 * - Replay: agy replays the whole history as session/update frames before
 *   the session/load result. `replaying` is true from the load request to its
 *   answer; nothing from that window reaches the turn, and a permission
 *   request in it is answered `cancelled`.
 * - Permissions: every request is answered, never left open. The policy
 *   (G3's) may be async; with none given, requests are cancelled (fail closed).
 *   cancel() answers every open request `cancelled` first, then sends
 *   session/cancel.
 */
import { spawn } from 'node:child_process';
import { AcpClient } from '../grok-worker/acp-client.mjs';
import {
  AGY_AUTO_UPDATE_ENV,
  AGY_AUTO_UPDATE_VALUE,
  AGY_CLIENT_CAPABILITIES,
  GEMINI_PLAN_ERROR_CODES,
  agyLaunchSpawn,
  assertAgyArgs,
  checkAgentInfo,
  classifyAgyExit,
  classifySpawnError,
  geminiPlanModelNeedsTelemetry,
  resolveAgyLaunch,
  scrubAgyRefusal,
  scrubAgyText,
} from './agy-host-interface.mjs';
import { extractGeminiPlanModels, modelSwitchCall } from './gemini-plan-models.mjs';

export const ACP_AUTH_REQUIRED = -32000;
export const ACP_RESOURCE_NOT_FOUND = -32002;
export const SESSION_CLOSE_TIMEOUT_MS = 3_000;
// After the SIGTERM of a dispose, agy gets this long before a SIGKILL.
export const AGY_KILL_GRACE_MS = 3_000;
export const STDERR_LINE_MAX = 16_384;
export const GEMINI_PLAN_ABORTED_CODE = 'gemini-plan.aborted';

/**
 * The part of an overlong stderr line that may be logged: scrubbed, cut at
 * its last whitespace (a token across the cut is dropped whole), scrubbed
 * again.
 */
export function headOfLongStderrLine(line, max = STDERR_LINE_MAX) {
  const window = scrubAgyText(line).slice(0, max);
  const cut = window.search(/\s\S*$/);
  return cut > 0 ? `${scrubAgyText(window.slice(0, cut))} [cut]` : '[cut]';
}

export class GeminiPlanAgentError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

export function isAcpAuthRequired(error) {
  return Number(error?.acp?.code) === ACP_AUTH_REQUIRED || error?.code === GEMINI_PLAN_ERROR_CODES.authenticationRequired;
}

function authError() {
  return new GeminiPlanAgentError(
    GEMINI_PLAN_ERROR_CODES.authenticationRequired,
    'Gemini (Google AI plan) is not signed in. Sign in under Settings → Gemini → Google AI plan.',
  );
}

/** The refusal of a model that needs agy's telemetry on. */
export function telemetryModelError(modelId) {
  return new GeminiPlanAgentError(
    GEMINI_PLAN_ERROR_CODES.modelNeedsTelemetry,
    `The model ${String(modelId || '').trim()} needs agy's telemetry on, and OAR always runs agy with telemetry off. Pick another model.`,
    { model: String(modelId || '').trim() },
  );
}

/**
 * The `_meta` of a gemini-plan session/new and session/load: agy (1.5.26+)
 * loads client MCP tools lazily through call_mcp_tool unless a server is
 * named in `_meta.antigravity.eagerMcpServers` (a list of server names), so
 * OAR's own servers are named there and their tools keep their schemas.
 * Only this agent sends it; the shared AcpClient adds no `_meta` itself.
 */
export function geminiPlanSessionExtra(mcpServers = []) {
  const names = (Array.isArray(mcpServers) ? mcpServers : [])
    .map((server) => String(server?.name || '').trim())
    .filter(Boolean);
  if (!names.length) return {};
  return { _meta: { antigravity: { eagerMcpServers: [...new Set(names)] } } };
}

/** A spawn failure (ENOENT, EACCES, …) as the host's stable code. */
function spawnError(error) {
  if (!error?.code || typeof error.code !== 'string' || !/^E[A-Z]+$/.test(error.code)) return error;
  const classified = classifySpawnError(error);
  return new GeminiPlanAgentError(classified.code, classified.message, { cause: error });
}

/** The default permission policy: cancel (G3 supplies the real one). */
export function cancelAllPermissions() {
  return null;
}

function outcomeOf(answer) {
  if (typeof answer === 'string' && answer.trim()) return { outcome: 'selected', optionId: answer.trim() };
  if (answer && answer.outcome === 'selected' && String(answer.optionId || '').trim()) {
    return { outcome: 'selected', optionId: String(answer.optionId).trim() };
  }
  return { outcome: 'cancelled' };
}

/**
 * The host's launch for one `agy acp`, or a GeminiPlanAgentError. Only the
 * Settings values, the data dir, the env, the platform and the host's binary
 * check options (tests: a fake agy's allow-list and ACL readers) pass through.
 */
export function resolveGeminiPlanLaunch({ settings = {}, dataDir = '', env = process.env, platform = process.platform, binaryOptions = {} } = {}) {
  let launch;
  try {
    launch = resolveAgyLaunch({ mode: 'acp', settings, dataDir, env, platform, binaryOptions });
  } catch (error) {
    throw new GeminiPlanAgentError(GEMINI_PLAN_ERROR_CODES.agyMissing, scrubAgyText(error?.message || 'agy cannot be started'), { cause: error });
  }
  if (!launch?.ok) {
    throw new GeminiPlanAgentError(launch?.code || GEMINI_PLAN_ERROR_CODES.agyMissing, scrubAgyRefusal(launch?.message || 'agy cannot be started'), { detail: launch?.path });
  }
  // The host's guarantees, checked once more before anything runs.
  try {
    assertAgyArgs(launch.args);
  } catch (error) {
    throw new GeminiPlanAgentError(GEMINI_PLAN_ERROR_CODES.agyUnsupported, error.message);
  }
  if (launch.env?.[AGY_AUTO_UPDATE_ENV] !== AGY_AUTO_UPDATE_VALUE) {
    throw new GeminiPlanAgentError(GEMINI_PLAN_ERROR_CODES.agyUnsupported, `${AGY_AUTO_UPDATE_ENV}=${AGY_AUTO_UPDATE_VALUE} is missing from the agy environment`);
  }
  return launch;
}

export async function createGeminiPlanAgent({
  // resolveAgyLaunch's inputs (settings, dataDir, env, platform, binaryOptions).
  launchOptions = {},
  cwd = process.cwd(),
  nativeSessionId = '',
  model = '',
  mcpServers = [],
  permissionPolicy = cancelAllPermissions,
  AcpClientImpl = AcpClient,
  spawnImpl = undefined,
  // Frames that belong to no turn (outside a prompt, outside the replay).
  onIdleUpdate = () => {},
  // Aborts the start: agy is killed and the call rejects with GEMINI_PLAN_ABORTED_CODE.
  signal = null,
  dbg = () => {},
} = {}) {
  // A model that needs telemetry is refused before agy starts.
  if (geminiPlanModelNeedsTelemetry(String(model || ''))) throw telemetryModelError(model);
  const launch = resolveGeminiPlanLaunch(launchOptions);
  const sessionExtra = geminiPlanSessionExtra(mcpServers);
  const client = new AcpClientImpl({
    command: launch.command,
    args: [...launch.args],
    env: launch.env,
    cwd,
    mcpServers,
    clientCapabilities: AGY_CLIENT_CAPABILITIES,
    childEnv: (env) => ({ ...env }),
    // Only if the listener below were ever detached: never an allow.
    permissionPolicy: () => null,
    agentLabel: 'Gemini',
    // Every session/cancel, the prompt watchdog's too, answers the open
    // permission requests first.
    beforeCancel: () => markCancelling(),
    killGraceMs: AGY_KILL_GRACE_MS,
    // Exactly the host's launch: its command, args and env, nothing else.
    spawnImpl: agyLaunchSpawn(launch, spawnImpl || spawn),
  });
  client.on('error', () => {});
  // stderr is scrubbed by whole lines: a token split across two chunks is
  // joined before the scrub sees it. A line longer than STDERR_LINE_MAX is
  // scrubbed first, then cut at its last whitespace and scrubbed again; the
  // rest of that line is dropped up to its newline, so a token across the
  // cut never shows in part.
  let stderrTail = '';
  let stderrDropping = false;
  // agy's exit and whether stderr named a missing CPU feature: a start that
  // dies of SIGILL is refused as gemini-plan.cpu_unsupported.
  let exitInfo = null;
  let cpuStderr = '';
  client.on('exit', (info) => { exitInfo = info || {}; });
  client.on('stderr', (text) => {
    if (!cpuStderr && classifyAgyExit({ stderr: `${stderrTail}${text}` })) cpuStderr = `${stderrTail}${text}`;
  });
  const logStderrLine = (line) => {
    const clean = scrubAgyText(line).trim();
    if (clean) dbg('agy stderr', clean.slice(0, 400));
  };
  client.on('stderr', (text) => {
    stderrTail += String(text || '');
    const lines = stderrTail.split(/\r?\n/);
    stderrTail = lines.pop() || '';
    for (const line of lines) {
      if (stderrDropping) {
        stderrDropping = false;
        continue;
      }
      logStderrLine(line);
    }
    if (stderrDropping) {
      stderrTail = '';
      return;
    }
    if (stderrTail.length > STDERR_LINE_MAX) {
      logStderrLine(headOfLongStderrLine(stderrTail));
      stderrTail = '';
      stderrDropping = true;
    }
  });
  // stderr can still arrive after exit: a line cut there, by the exit or
  // by the length, keeps dropping its rest up to its newline.
  client.on('exit', () => {
    if (stderrTail && !stderrDropping) {
      logStderrLine(stderrTail);
      stderrDropping = true;
    }
    stderrTail = '';
  });

  let sessionId = '';
  // The slash commands agy listed for the session (available_commands_update).
  let commands = [];
  // The JSON-RPC id of the session/load in flight. The replay window ends
  // the moment its answer is read (the client drops it from `pending`), not
  // when the awaiting code runs: frames read in the same chunk after the
  // answer are live.
  let loadRequestId = null;
  const isReplaying = () => loadRequestId !== null && client.pending?.has?.(loadRequestId) === true;
  let updateSink = null;
  let policy = typeof permissionPolicy === 'function' ? permissionPolicy : cancelAllPermissions;
  // JSON-RPC id → { params } of a permission request not answered yet.
  const openPermissions = new Map();
  let exited = false;
  client.on('exit', () => { exited = true; });

  const answerPermission = (id, outcome) => {
    if (!openPermissions.delete(id)) return false;
    try { client.respond(id, { outcome }); } catch (error) { dbg('permission respond failed', error?.message || String(error)); }
    return true;
  };

  // From a cancel until the next turn's sink is set, every permission request
  // is answered `cancelled` without asking the policy, and a policy answer
  // that comes back after the cancel is replaced by `cancelled`. `cancelSeq`
  // counts cancels, so an answer is checked against the cancel it raced.
  let cancelling = false;
  let cancelSeq = 0;
  function markCancelling() {
    cancelling = true;
    cancelSeq += 1;
    for (const id of [...openPermissions.keys()]) answerPermission(id, { outcome: 'cancelled' });
  }

  client.on('permission', (msg) => {
    const id = msg.id;
    openPermissions.set(id, { params: msg.params || {} });
    if (isReplaying() || cancelling) {
      answerPermission(id, { outcome: 'cancelled' });
      return;
    }
    const askedAt = cancelSeq;
    Promise.resolve()
      .then(() => policy(msg.params || {}, { sessionId }))
      .then((answer) => outcomeOf(answer), () => ({ outcome: 'cancelled' }))
      .then((outcome) => {
        answerPermission(id, cancelling || cancelSeq !== askedAt ? { outcome: 'cancelled' } : outcome);
      });
  });

  client.on('notification', (msg) => {
    if (msg?.method !== 'session/update') return;
    const frameSession = msg.params?.sessionId;
    if (sessionId && frameSession && frameSession !== sessionId) return;
    if (isReplaying()) return;
    const update = msg.params?.update;
    if (!update || typeof update !== 'object') return;
    // The command list is session state, whenever it comes (agy sends it
    // right after session/new, before any turn).
    if (update.sessionUpdate === 'available_commands_update') {
      const list = Array.isArray(update.availableCommands) ? update.availableCommands : [];
      commands = list.map((entry) => String(entry?.name || '').trim().replace(/^\//, '')).filter(Boolean);
    }
    if (updateSink) updateSink(update);
    else onIdleUpdate(update);
  });

  async function dispose() {
    for (const id of [...openPermissions.keys()]) answerPermission(id, { outcome: 'cancelled' });
    await client.dispose();
  }

  // A stop while agy starts (initialize, session/load or /new) kills it at
  // once instead of waiting out the request timeouts.
  const abortError = () => new GeminiPlanAgentError(GEMINI_PLAN_ABORTED_CODE, 'agy start was stopped');
  const onAbort = () => { void dispose(); };
  signal?.addEventListener?.('abort', onAbort, { once: true });
  const stopIfAborted = async () => {
    if (!signal?.aborted) return;
    await dispose();
    throw abortError();
  };
  await stopIfAborted();

  let initializeResult;
  try {
    initializeResult = await client.initialize({ name: 'oar', version: '1.0.0' });
  } catch (error) {
    await dispose();
    if (signal?.aborted) throw abortError();
    const cpu = classifyAgyExit({ ...(exitInfo || {}), stderr: cpuStderr });
    if (cpu) throw new GeminiPlanAgentError(cpu.code, cpu.message, { cause: error });
    throw spawnError(error);
  }
  await stopIfAborted();
  const versionCheck = checkAgentInfo(initializeResult, launch.entry);
  if (!versionCheck?.ok) {
    await dispose();
    throw new GeminiPlanAgentError(
      versionCheck?.code || GEMINI_PLAN_ERROR_CODES.agyUnsupported,
      scrubAgyText(versionCheck?.message || `Unsupported agy build ${versionCheck?.found || 'unknown'}.`),
      { found: versionCheck?.found || null },
    );
  }

  let resumeFailed = false;
  let sessionResult = null;
  const resumeId = String(nativeSessionId || '').trim();
  const capabilities = initializeResult?.agentCapabilities || {};
  if (resumeId) {
    if (capabilities.loadSession !== true) {
      resumeFailed = true;
      dbg('agy does not advertise loadSession; starting a new session');
    } else {
      // request() takes this id synchronously when sessionLoad is called.
      loadRequestId = client.nextId;
      try {
        sessionResult = await client.sessionLoad(resumeId, cwd, sessionExtra) || {};
        sessionId = resumeId;
      } catch (error) {
        loadRequestId = null;
        if (signal?.aborted) {
          await dispose();
          throw abortError();
        }
        if (isAcpAuthRequired(error)) {
          await dispose();
          throw authError();
        }
        resumeFailed = true;
        dbg('agy session/load failed; starting a new session', error?.acp?.code ?? '', error?.message || String(error));
      } finally {
        loadRequestId = null;
      }
    }
  }
  if (!sessionId) {
    try {
      sessionResult = await client.sessionNew(cwd, sessionExtra);
    } catch (error) {
      await dispose();
      if (signal?.aborted) throw abortError();
      if (isAcpAuthRequired(error)) throw authError();
      throw spawnError(error);
    }
    sessionId = String(sessionResult?.sessionId || '').trim();
    if (!sessionId) {
      await dispose();
      throw new Error('agy session/new did not return a sessionId');
    }
  }
  const models = extractGeminiPlanModels(sessionResult);
  // agy's own current model, also when the offered list leaves it out.
  let currentModelId = String(sessionResult?.models?.currentModelId || '').trim();
  // agy's own list, refused entries included: an opaque id is judged by its entry's name too.
  const agyModelList = Array.isArray(sessionResult?.models?.availableModels) ? sessionResult.models.availableModels : [];
  const needsTelemetry = (id) => geminiPlanModelNeedsTelemetry(id, agyModelList);
  // The session's modes as agy listed them (session/new or session/load) and
  // the one it is in; promptCapabilities from initialize (image, audio, …).
  const modeList = Array.isArray(sessionResult?.modes?.availableModes) ? sessionResult.modes.availableModes : [];
  const availableModeIds = modeList.map((entry) => String(entry?.id || entry?.modeId || '').trim()).filter(Boolean);
  let currentModeId = String(sessionResult?.modes?.currentModeId || '').trim();
  const promptCapabilities = capabilities.promptCapabilities && typeof capabilities.promptCapabilities === 'object'
    ? { ...capabilities.promptCapabilities }
    : {};

  /** session/set_mode; `{ ok, modeId, changed }` or `{ ok:false, reason }`. */
  async function setMode(modeId) {
    const id = String(modeId || '').trim();
    if (!id || id === currentModeId) return { ok: true, modeId: currentModeId, changed: false };
    try {
      await client.request('session/set_mode', { sessionId, modeId: id }, 30_000);
      currentModeId = id;
      return { ok: true, modeId: id, changed: true };
    } catch (error) {
      dbg('agy mode switch failed', id, error?.message || String(error));
      return { ok: false, reason: error?.message || String(error) };
    }
  }

  /** Switch the session's model; `{ ok, modelId }` or `{ ok:false, reason, code? }`. */
  async function setModel(modelId) {
    const id = String(modelId || '').trim();
    if (needsTelemetry(id)) {
      return { ok: false, code: GEMINI_PLAN_ERROR_CODES.modelNeedsTelemetry, reason: telemetryModelError(id).message };
    }
    if (!id || id === currentModelId) return { ok: true, modelId: currentModelId, changed: false };
    const call = modelSwitchCall(sessionId, id, sessionResult);
    if (!call) return { ok: false, reason: 'no model switch advertised' };
    try {
      await client.request(call.method, call.params, 30_000);
      currentModelId = id;
      return { ok: true, modelId: id, changed: true };
    } catch (error) {
      dbg('agy model switch failed', call.method, error?.message || String(error));
      return { ok: false, reason: error?.message || String(error) };
    }
  }

  const initialModel = String(model || '').trim();
  const initialSwitch = initialModel ? await setModel(initialModel) : { ok: true, changed: false };
  await stopIfAborted();
  signal?.removeEventListener?.('abort', onAbort);
  // The asked model, once agy's list shows its entry, and agy's own default
  // (or a resumed session's model) may be one that needs telemetry: refused
  // too, the process ended, nothing sent.
  const refusedId = initialSwitch.code === GEMINI_PLAN_ERROR_CODES.modelNeedsTelemetry
    ? initialModel
    : (needsTelemetry(currentModelId) ? currentModelId : '');
  if (refusedId) {
    const refused = telemetryModelError(refusedId);
    await dispose();
    throw refused;
  }

  return {
    client,
    get sessionId() { return sessionId; },
    get exited() { return exited || client.dead === true; },
    resumeFailed,
    models,
    initialSwitch,
    get currentModelId() { return currentModelId; },
    availableModeIds,
    get currentModeId() { return currentModeId; },
    setMode,
    promptCapabilities,
    get commands() { return commands; },
    setCommands(names) { commands = Array.isArray(names) ? names.slice() : []; },
    setModel,
    /** The turn's frame sink (null between turns); a new turn's sink ends the cancel state. */
    setUpdateSink(fn) {
      updateSink = typeof fn === 'function' ? fn : null;
      if (updateSink) cancelling = false;
    },
    get cancelling() { return cancelling; },
    setPermissionPolicy(fn) { policy = typeof fn === 'function' ? fn : cancelAllPermissions; },
    openPermissionCount: () => openPermissions.size,
    prompt(blocks, watchdog = {}) {
      return client.sessionPrompt(sessionId, blocks, null, {}, watchdog);
    },
    /**
     * Answer every open permission `cancelled` (markCancelling), then send
     * session/cancel; requests after it are cancelled until the next turn.
     */
    cancel() {
      markCancelling();
      client.sessionCancel(sessionId);
    },
    kill: () => dispose(),
    /** session/close best effort, then the process goes. */
    async close() {
      if (!exited && !client.dead) {
        await client.request('session/close', { sessionId }, SESSION_CLOSE_TIMEOUT_MS).catch(() => {});
      }
      await dispose();
    },
  };
}
