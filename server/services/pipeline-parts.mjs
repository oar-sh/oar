'use strict';

/**
 * The pipelines' parts as the server wires them: the pipeline service
 * (pipeline-service.mjs), its run engine (pipeline-engine.mjs) and the bus
 * the engine hears its steps' sessions on (pipeline-events.mjs), made when
 * first used. The relay's other services reach them here:
 *
 * - relay events: the bus taps (usePipelineBus), a pipeline's subscriptions
 *   resolved by id or key (usePipelines), each run or step edge recorded
 *   (recordPipelineChanged), a deleted pipeline's subscriptions ended;
 * - relay asks: a hold's owner card is the relay's own `pipeline_hold` card
 *   (an owner_gate's `pipeline_gate`) (raise, withdraw, status), its answer
 *   and its close go to the engine;
 * - the activity tracker: a step's session's last activity (stalls);
 * - compaction: a step follows its session into the compacted one, and so
 *   do the session's pipeline grants;
 * - projects: a run mirrored into its linked project (pipeline-project-link.mjs);
 * - agents' rights: the sessions' grants per pipeline (pipeline-grants.mjs),
 *   asked on the caller context's card and ended with a deleted pipeline;
 *   a pipeline's allowed maintainer holds edit and run on it through a
 *   resolver (pipeline-maintainer.mjs), whose Allow card (`pipeline_maintainer`)
 *   is answered here, not by the engine.
 *
 * Agent, check and image steps run through the executors (pipeline-executors.mjs),
 * an image step held at its run's image limits (pipeline-image-hold.mjs);
 * a step's files are registered on its result (pipeline-files.mjs) and read
 * by the next step, copied from a paired relay when they lie there
 * (pipeline-file-copy.mjs). Other handlers and routes register on `engine()`.
 *
 * The triggers (pipeline-triggers.mjs) are made with them: every
 * committed change re-syncs the pipeline's schedule rows, and every event
 * the relay records reaches `triggers().observe` (after the recording, on a
 * later tick, so an event never starts a run inside another write).
 *
 * Script steps (pipeline-scripts.mjs) and the relay's GPU line
 * (pipeline-resources.mjs) are made here with the engine; their routes come
 * with registerScriptRoutes.
 */

import { OPENAI_IMAGE_PRESETS_SETTING_KEY, parseOwnOpenAIImagePresets } from '../../shared/openai-image-presets.mjs';
import { controlPortType, declaredControl } from '../../shared/pipeline-controls.mjs';
import { PICK_SEGMENT_TYPE, RELAY_HOLD_SEGMENT_TYPE, RELAY_REBOOT_SEGMENT_TYPE, RESOURCES_SEGMENT_TYPE } from '../../shared/pipeline-local-segments.mjs';
import { listItemPort, portConstraints, readSegmentInput, segmentOutputPorts } from '../../shared/pipeline-ports.mjs';
import { registerPipelineFileRoutes } from '../routes/pipeline-file-routes.mjs';
import { registerPipelineScriptRoutes } from '../routes/pipeline-script-routes.mjs';
import { registerPipelineRoutes } from '../routes/pipeline-routes.mjs';
import { registerPipelineRootRoutes } from '../routes/pipeline-root-routes.mjs';
import { registerRelaySecretRoutes } from '../routes/relay-secret-routes.mjs';
import { registerMcpServerRoutes } from '../routes/mcp-server-routes.mjs';
import { createMcpServerRegistry } from './mcp-server-registry.mjs';
import { createMcpGateway } from './mcp-gateway/gateway.mjs';
import { createMcpSessionDelivery } from './mcp-gateway/session-delivery.mjs';
import { createMcpAgentAccess } from './mcp-agent-access.mjs';
import { createMcpAgentChanges } from './mcp-agent-changes.mjs';
import { createMcpAgentTool } from './mcp-agent-tool.mjs';
import { createPipelineCalls } from './pipeline-calls.mjs';
import { createPipelineEngine } from './pipeline-engine.mjs';
import { createPipelineEventBus } from './pipeline-events.mjs';
import { createPipelineExecutors } from './pipeline-executors.mjs';
import { createPipelineFileCopy, PIPELINE_FILE_COPY_CODES } from './pipeline-file-copy.mjs';
import { createPipelineFiles, pipelineRunDir } from './pipeline-files.mjs';
import { createPipelineGrants } from './pipeline-grants.mjs';
import { AUDIO_HOLD_KIND, createPipelineImageHold } from './pipeline-image-hold.mjs';
import { createPipelineImageLimits, PIPELINE_AUDIO_LIMITS } from './pipeline-image-limits.mjs';
import { createPipelineMaintainer, PIPELINE_MAINTAINER_SYSTEM } from './pipeline-maintainer.mjs';
import { OPENAI_AUDIO_BOOKING_BILLING, OPENAI_AUDIO_DAILY_CAP_REACHED_CODE } from '../../shared/openai-audio-spend.mjs';
import { createPipelineProjectLink } from './pipeline-project-link.mjs';
import { createPipelineRootSetting, pipelineRootOf } from './pipeline-root.mjs';
import { createRelayNameCheck } from './pipeline-relay-names.mjs';
import { createLaterCancels, createRelaySeen, createRelayStates } from './pipeline-relay-offline.mjs';
import { createRemoteCalls } from './pipeline-remote-calls.mjs';
import { createPipelineResources } from './pipeline-resources.mjs';
import { createRelayHoldSegments, startBusyCheck } from './pipeline-relay-hold-segment.mjs';
import { createResourcesHandler } from './pipeline-resources-segment.mjs';
import { createPipelineRunWaiter } from './pipeline-run-waiter.mjs';
import { confineCwd } from './pipeline-script-runner.mjs';
import { createPickHandler } from './pipeline-pick.mjs';
import { createMaintainerCases } from './pipeline-maintainer-cases.mjs';
import { createPipelineScripts } from './pipeline-scripts.mjs';
import { createPipelineService, PIPELINE_ACCESS_CARD_SYSTEM } from './pipeline-service.mjs';
import { localInputs, registerSegmentHandlers } from './pipeline-segments.mjs';
import { createPipelineTriggers } from './pipeline-triggers.mjs';
import { createRelaySecretService } from './relay-secret-service.mjs';
import { readPipelineSessionRef } from '../public/app/pipeline-session-ref.mjs';
import { parseRemoteRelayOriginJson } from '../repositories/remote-relay-repository.mjs';

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const isMap = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * The input ports of a step's segment, typed: a long form's own type, else
 * the port its wire reads (a pipeline input or another segment's output).
 */
export function stepInputPorts(ctx) {
  const model = isMap(ctx?.model) ? ctx.model : {};
  const inputs = isMap(ctx?.segment?.inputs) ? ctx.segment.inputs : {};
  return Object.entries(inputs).map(([name, raw]) => {
    const { source, port } = readSegmentInput(raw);
    if (port?.type !== undefined) return { ...port, name };
    let from = null;
    if (source.kind === 'input') from = (Array.isArray(model.inputs) ? model.inputs : []).find((entry) => isMap(entry) && entry.name === source.name);
    else if (source.kind === 'control') from = declaredControl(model, source.name) ? { type: controlPortType(declaredControl(model, source.name).type) } : null;
    else if (source.kind === 'segment' && isMap(model.segments?.[source.segment])) from = segmentOutputPorts(model.segments[source.segment], model).find((entry) => entry.name === source.port);
    return from ? { ...from, name } : { name };
  });
}

/**
 * The routes on `parts`: the Pipelines view (pipeline-routes.mjs, its run
 * viewer's on the engine), Settings → Secrets (relay-secret-routes.mjs),
 * Settings → MCP servers (mcp-server-routes.mjs, they name its secrets),
 * Settings → Pipeline folder (pipeline-root-routes.mjs, on `pipelineRoot`,
 * else the parts' own setting) and a run's files (pipeline-file-routes.mjs).
 */
export function registerPipelinePartRoutes(app, { auth, parts, pipelineRoot = null, remoteRelayInbound = null, logger = console }) {
  registerPipelineRoutes(app, { auth, service: () => parts.service(), engine: () => parts.engine(), executors: () => parts.executors(), dataDir: () => parts.dataDir(), remoteRelayInbound, logger });
  registerRelaySecretRoutes(app, { auth, secrets: () => parts.secrets(), remoteRelayInbound, logger });
  registerMcpServerRoutes(app, { auth, registry: () => parts.mcpServers?.() ?? null, gateway: () => parts.mcpGateway?.() ?? null, testGateway: () => parts.mcpTestGateway?.() ?? null, agentAccess: () => parts.mcpAgentAccess?.() ?? null, remoteRelayInbound, logger });
  registerPipelineRootRoutes(app, { auth, setting: () => pipelineRoot || parts.pipelineRoot?.() || null, remoteRelayInbound, logger });
  registerPipelineFileRoutes(app, { auth, files: () => parts.files(), remoteRelayInbound, logger });
}

export function createPipelineParts({
  db,
  selfRelayId = () => '',
  // This relay's id as stored, never made ('' while none is); recover() is
  // skipped without one, so a bare start writes nothing (database-file.mjs).
  peekSelfRelayId = null,
  relayEvents = null,
  relayAsks = () => null,
  tracker = () => null,
  emit = null,
  mirrorRoot = () => null,
  // The project parts (project-tool.mjs), for the runs' project link.
  projects = () => null,
  // Each committed change of a pipeline, after the engine heard it (the
  // Pipelines view's `pipelines_changed` to the browsers).
  onPipelinesChanged = null,
  // The relay schedule service: pipeline schedules are its rows.
  schedules = () => null,
  later = (fn) => setImmediate(fn),
  // The caller context's approval card (remote-relay-caller-context
  // requestApproval), for a pipeline grant's card (pipeline-grants.mjs).
  requestApproval = null,
  // Script steps: run folders under <dataDir>/pipelines, cwd inside the
  // pipeline root; paired relays through the registry and the client.
  dataDir = '',
  // The pipeline root, read at each step start: a path (the workspace root)
  // or pipeline-root.mjs's { root, kind, workspace } (Settings → Pipeline folder).
  workspaceRoot = () => '',
  // The relay's config (a getter) and its file: given, Settings → Pipeline
  // folder is kept there and the pipeline root and the mirror's root are its
  // resolve() (pipeline-root.mjs), COPILOT_PIPELINE_ROOT in `env` winning.
  config = null,
  configPath = '',
  env = process.env,
  relays = null,
  relayClient = () => null,
  // The provider keys (saved and from the environment) read_run's log tails
  // must not show; a throw gives no tail.
  logSecrets = () => [],
  // Agent and check steps (pipeline-executors.mjs): the message statements,
  // the session worker's wake, the dispatcher's pipelineCalls (or null).
  stmts = null,
  wake = () => {},
  pipelineCalls = () => null,
  // The image spend service, for the pipelines' image limits.
  imageSpend = null,
  // The audio spend service (the same service, billing 'audio') and the OpenAI
  // provider settings ({ configured, apiKey, baseUrl }): the audio segment. Without
  // the settings there is no audio segment.
  audioSpend = null,
  openAISettings = null,
  // The session-state root (as the conversation read route gets it): where an image step's pictures are.
  resolveSessionStateRoot = null,
  // The timers of run_pipeline's waits (tests give fake ones).
  runWaiterTimers = null,
  // The storage hold (storage-hold.mjs): while it holds, the engine starts and times out no step.
  isHeld = () => false,
  // The maintenance hold (relay-maintenance-hold.mjs) and what the relay is busy with
  // (() => ({ host, tasks })): the relay_hold and relay_reboot segments. Without the hold there are none.
  maintenanceHold = null,
  relayActivity = null,
  // token => { conversationId } | null: the owner secret store's verifyGatewayToken. Without it there is no MCP gateway.
  verifyGatewayToken = null,
  // conversationId => oarg1_ token: the owner secret store's mintGatewayToken (a worker's delivery carries it).
  mintGatewayToken = null,
  // The agy/Grok bridge's oarg2_ tokens: the owner secret store's mintBridgeToken and verifyBridgeToken.
  mintBridgeToken = null,
  verifyBridgeToken = null,
  logger = console,
} = {}) {
  let built = null;
  let grants = null;
  let maintainer = null;
  let compactedSql = null;
  let conversationSql = null;
  let stepHomeSql = null;
  let cwdSql = null;
  let scriptCwdSql = null;
  // (relay, key) => what that relay last said of its pipeline, for the save check of remote calls.
  let remoteCallFacts = null;
  // The relay's secret store (Settings → Secrets; http segments resolve from it).
  let secretService = null;
  const secrets = () => (db ? (secretService ??= createRelaySecretService({ db })) : null);
  // Settings → MCP servers (mcp-server-registry.mjs): the servers name the store's secrets.
  // Each add, edit and delete there starts or stops the gateway (syncMcpGateway).
  let mcpServerRegistry = null;
  const syncedRegistry = (registry) => {
    const then = (method) => (...args) => { const out = registry[method](...args); syncMcpGateway(); return out; };
    return { ...registry, create: then('create'), update: then('update'), remove: then('remove') };
  };
  const mcpServers = () => (db ? (mcpServerRegistry ??= syncedRegistry(createMcpServerRegistry({ db }))) : null);
  // The OAR MCP gateway (mcp-gateway/gateway.mjs): the sessions' way to those servers. It
  // runs only while a server is enabled: before that no listener, no port file, no sweeper.
  let gateway = null;
  // Set by close() (the relay stops): no gateway starts after it.
  let gatewayDisposed = false;
  let gatewaySync = Promise.resolve(0);
  const mcpGateway = () => gateway;
  const newMcpGateway = () => (db && dataDir && typeof verifyGatewayToken === 'function'
    ? createMcpGateway({ db, dataDir, verifyToken: verifyGatewayToken, mintBridgeToken, verifyBridgeToken, logger })
    : null);
  // The owner's switches for agents, their notices and relay_tool's MCP family (mcp-agent-tool.mjs).
  let mcpAgentAccess = null;
  let mcpAgentChanges = null;
  const mcpAccess = () => (db ? (mcpAgentAccess ??= createMcpAgentAccess({ db })) : null);
  const mcpChanges = () => (db ? (mcpAgentChanges ??= createMcpAgentChanges({ db })) : null);
  const anyMcpServerOn = () => { try { return !!mcpServers()?.list().some((server) => server.enabled); } catch { return false; } };
  /** Starts the gateway with the first enabled server, stops it with the last; resolves the port (0 when off). */
  function syncMcpGateway() {
    const step = async () => {
      if (!gatewayDisposed && anyMcpServerOn() && (gateway ??= newMcpGateway())) {
        const port = await gateway.start();
        if (port) return port;
      }
      const closing = gateway;
      gateway = null;
      await closing?.close();
      return 0;
    };
    gatewaySync = gatewaySync.then(step, step);
    return gatewaySync;
  }
  // Settings → Pipeline folder (pipeline-root.mjs), or null without a config; read at each step start.
  const rootSetting = config ? createPipelineRootSetting({ config, configPath, env, workspaceRoot: () => pipelineRootOf(workspaceRoot()).workspace }) : null;
  const pipelineRoot = () => (rootSetting ? rootSetting.resolve() : workspaceRoot());
  // run_pipeline's wait_seconds (pipeline-run-waiter.mjs): fed by the engine's changes.
  const runWaiter = createPipelineRunWaiter({ ...(runWaiterTimers ? { timers: runWaiterTimers } : {}), logger });

  function currentGrants() {
    if (grants) return grants;
    if (!db) throw new Error('pipelines need the database');
    grants = createPipelineGrants({
      db,
      requestApproval: typeof requestApproval === 'function' ? (request) => requestApproval(request) : null,
      logger,
    });
    // The allowed maintainer's session: edit and run on its own pipeline.
    grants.addResolver((request) => currentMaintainer().resolver(request));
    return grants;
  }

  function currentMaintainer() {
    if (maintainer) return maintainer;
    if (!db) throw new Error('pipelines need the database');
    maintainer = createPipelineMaintainer({ db, selfRelayId: () => text(selfRelayId()), cards, liveConversationId, logger });
    return maintainer;
  }

  // The owner's own image presets as an image step starts (app_settings, as a send by hand reads them).
  function ownImagePresets() {
    try {
      return parseOwnOpenAIImagePresets(stmts?.getAppSetting?.get?.(OPENAI_IMAGE_PRESETS_SETTING_KEY)?.value ?? '');
    } catch {
      return [];
    }
  }

  // The conversation `id` goes on in (its compactions followed, at most 20).
  function liveConversationId(id) {
    let current = text(id);
    compactedSql ??= db.prepare('SELECT compacted_into FROM conversations WHERE id = ?');
    for (let step = 0; step < 20 && current; step += 1) {
      const next = text(compactedSql.get(current)?.compacted_into);
      if (!next || next === current) break;
      current = next;
    }
    return current;
  }

  function sessionActivity(id) {
    const at = tracker()?.describe?.(id)?.lastActivityAt;
    return at ? Date.parse(at) || null : null;
  }

  const cards = {
    raise: (card) => relayAsks()?.createPipelineCard?.(card) || null,
    withdraw: (askId) => relayAsks()?.withdrawPipelineCard?.(askId),
    // Whether withdraw(askId) would take the card back now (nothing changes): a hook may settle only such a gate.
    takeable: (askId) => relayAsks()?.canWithdrawPipelineCard?.(askId) === true,
    status: (askId) => relayAsks()?.get?.(askId) || null,
    // The run view's answer to a hold with a card: the card is answered, so it closes everywhere.
    answer: (askId, value) => {
      const asks = relayAsks();
      if (!asks?.answer) throw Object.assign(new Error('no card store'), { code: 'notFound' });
      return asks.answer(askId, value);
    },
  };

  function current() {
    if (built) return built;
    if (!db) throw new Error('pipelines need the database');
    const self = text(selfRelayId());
    const bus = createPipelineEventBus({ logger });
    let engine = null;
    let triggers = null;
    const service = createPipelineService({
      db,
      selfRelayId: self,
      // Read at each mirror write or read: the pipeline root as it is then.
      mirrorRoot: () => (rootSetting ? rootSetting.resolve() : mirrorRoot()),
      // The paired relays a file names (offline:, relay conditions, remote calls).
      // The MCP servers executor.mcp names (its pipelines flag), checked at each save and read.
      mcpServers,
      relayCheck: createRelayNameCheck({ selfName: () => relays?.selfName?.() || '', registry: relays, facts: (relay, key) => remoteCallFacts?.(relay, key) ?? null }),
      maintainer: currentMaintainer(),
      // The owner's card when an agent's save turns "Agents may run" off.
      cards,
      logger,
      onChange: (change) => {
        // The owner's "Agents may run and control" changes no run and no trigger: the browsers hear it.
        const access = change?.action === 'agents_may_run';
        if (!access) try { engine?.pipelineChanged(change); } catch (error) { logger?.warn?.(`[pipelines] run engine missed a change: ${error?.message || error}`); }
        try { onPipelinesChanged?.(change); } catch (error) { logger?.warn?.(`[pipelines] change not told: ${error?.message || error}`); }
        // A run edge or a control's flip changes no trigger.
        if (!access && change?.action !== 'run' && change?.action !== 'control') triggers?.pipelineChanged(change);
        if (change?.action === 'delete') {
          try {
            relayEvents?.endPipelineSubscriptions?.(change.pipelineId, { detail: { pipelineId: change.pipelineId, pipelineKey: change.key || '' } });
          } catch {}
          // A deleted pipeline keeps no session's grant (a restore asks again).
          try { currentGrants().revokePipeline(change.pipelineId); } catch {}
        }
      },
    });
    // The `pipeline` segment; a child run's changes reach its parent step through the onChange chain.
    const calls = createPipelineCalls({ db, engine: () => engine, selfRelayId: () => self, logger });
    engine = createPipelineEngine({
      db,
      pipelines: service,
      selfRelayId: self,
      bus,
      cards,
      emit,
      // A child's change reaches its parent step first, so a record that throws does not lose it.
      onChange: (detail, options) => {
        try { calls.onChange(detail, options); } catch (error) { logger?.warn?.(`[pipelines] parent step missed a child's change: ${error?.message || error}`); }
        relayEvents?.recordPipelineChanged?.(detail, options);
        // run_pipeline's waits (wait_seconds) hear their run's changes.
        try { runWaiter.notify(detail); } catch {}
      },
      calls,
      liveConversationId,
      sessionActivity,
      // A local file ref's size, type and pixels as this relay reads them (docs/pipelines.md, Ports), inside the
      // pipeline folder and the workspace root only; a file elsewhere is measured by its step, in its working directory.
      measureFile: (ref) => {
        if (!files) return null;
        const place = pipelineRootOf(pipelineRoot());
        return files.measureRef(ref, { roots: [...new Set([place.root, place.workspace].filter(Boolean))] });
      },
      isHeld,
      logger,
    });
    calls.register();
    const projectLink = createPipelineProjectLink({ engine, pipelines: service, projects, db, liveConversationId, logger });
    projectLink.register();
    let scripts = null;
    // Shared by the steps on paired relays: the last good call to each, and the cancels a lost relay could not take yet.
    const relaySeen = createRelaySeen();
    const laterCancels = createLaterCancels({ registry: relays, logger });
    // A `pipeline` segment with relay: <paired relay> runs that relay's pipeline; without it, calls.handler.
    let files = null;
    const remoteCalls = createRemoteCalls({
      db,
      engine,
      pipelines: () => service,
      localHandler: calls.handler,
      registry: relays,
      client: relayClient,
      selfName: () => relays?.selfName?.() || '',
      selfRelayId: () => self,
      relaySeen,
      laterCancels,
      isLocalRef: (relay) => (files ? files.isLocal(relay) : false),
      logger,
    });
    engine.registerHandler('pipeline', remoteCalls.handler);
    remoteCallFacts = (relay, key) => remoteCalls.factsOf(relay, key);
    const resources = createPipelineResources({
      db,
      logger,
      canStart: (runId) => engine.startsAllowedFor(runId),
      onFreed: () => {
        engine.poke();
        scripts?.serveTickets();
      },
    });
    scripts = createPipelineScripts({
      db,
      engine,
      resources,
      dataDir,
      workspaceRoot: () => pipelineRoot(),
      registry: relays,
      client: relayClient,
      selfName: () => relays?.selfName?.() || '',
      logSecrets,
      // A paired relay's script here gets its input files copied first (`home`: that relay).
      placeInputs: (ask) => fileCopy.localInputs(ask),
      // A script step's own files are checked here before it starts, wherever it runs.
      checkInputs: (ask) => scriptInputs(ask),
      laterCancels,
      relaySeen,
      callOps: remoteCalls.peerOps,
      logger,
    });
    engine.registerHandler('script', scripts.handler);
    engine.use(scripts.hooks);
    // What this relay has free now, its GPU line included (pipeline-resources-segment.mjs).
    engine.registerHandler(RESOURCES_SEGMENT_TYPE, createResourcesHandler({ gpuLine: () => resources.line('gpu') }));
    if (maintenanceHold) {
      const holdSegments = createRelayHoldSegments({
        hold: maintenanceHold,
        db,
        dataDir,
        ...(relayActivity ? { activity: relayActivity } : {}),
        typeOf: (runId, segment) => engine.runRevision(runId)?.model?.segments?.[segment]?.type,
        runCheck: (ask) => startBusyCheck({ ...ask, dataDir, workspaceRoot: pipelineRoot() }),
        selfRelayId: () => self,
        logger,
      });
      engine.registerHandler(RELAY_HOLD_SEGMENT_TYPE, holdSegments.gate);
      engine.registerHandler(RELAY_REBOOT_SEGMENT_TYPE, holdSegments.reboot);
      engine.use(holdSegments.hooks);
    }
    // The merge node after branches (pipeline-pick.mjs).
    // A branch's or a pick's `relay <name> online|offline`: the pairing's fresh state, else one short probe.
    const relayStates = createRelayStates({ registry: relays, seen: relaySeen, selfName: () => relays?.selfName?.() || '' });
    engine.registerHandler(PICK_SEGMENT_TYPE, createPickHandler({ steps: (ctx) => engine.readRun(ctx.run.id)?.steps || [], relayStates }));
    try { resources.sweep(); } catch (error) { logger?.warn?.(`[pipelines] the GPU line was not swept: ${error?.message || error}`); }
    // After the sweep: a paired relay's script still running from before the restart keeps its hold.
    try { scripts.restoreTickets(); } catch (error) { logger?.warn?.(`[pipelines] script tickets not restored: ${error?.message || error}`); }
    // A step's files (pipeline-files.mjs): its outputs' paths registered on its step_result.
    files = createPipelineFiles({ db, dataDir, selfRelayId: self, selfName: () => relays?.selfName?.() || '', logger });
    engine.use({ beforeResult: (step, outputs, { ports, run }) => files.beforeResult({ runId: run.id, stepId: step.id, cwd: stepCwd(step), ports, outputs }) });
    const imageLimits = createPipelineImageLimits({ db, imageSpend, logger });
    // An image step's hold under the run's limits (pipeline-image-hold.mjs): its card's Stop goes through the engine.
    const imageHold = createPipelineImageHold({
      imageLimits,
      pipelines: service,
      stopRun: (runId, options) => engine.controlRun(runId, options),
      db,
      selfRelayId: () => self,
      logger,
    });
    const fileCopy = createPipelineFileCopy({
      files,
      dataDir,
      client: { request: (...args) => relayClient().request(...args) },
      registry: relays,
      runTouches: ({ runId, relayId }) => runTouches(engine, runId, relayId),
      ticketCwds: (ask) => scripts.ticketCwds(ask),
      // The files its scripts named, and those of the runs it called here (remote calls).
      ticketFiles: (ask) => [...scripts.ticketFiles(ask), ...remoteCalls.calleeFiles(ask)],
      logger,
    });
    const executors = createPipelineExecutors({ db, engine, selfRelayId: () => self, selfName: () => relays?.selfName?.() || '', calls: pipelineCalls, stmts, emit, wake, liveConversationId, workspaceRoot: () => pipelineRoot(), mcpServers, mcpHealthOf: (name) => gateway?.health(name)?.state ?? null, stepLink: (step, run) => projectLink.sessionRefOf(step, run), stepPaused: (step, run) => projectLink.pausedOf(step, run), inboundEnabled: () => relays?.getSelfSettings?.()?.inboundEnabled === true, logger });
    executors.register();
    // The maintainer's cases on failure and route-loop holds (S16.4).
    const cases = createMaintainerCases({
      maintainer: currentMaintainer(),
      engine,
      sessions: { spawn: (args) => executors.maintainerSession(args), queue: (args) => executors.maintainerMessage(args) },
      repin: (runId, rev, actor) => calls.repinCaseRun(runId, rev, actor),
      liveConversationId,
      logTail: (args) => scripts.logTail(args),
      later,
      logger,
    });
    engine.use(cases.hooks);
    registerSegmentHandlers(engine, {
      relayStates,
      secrets,
      // {{ run.relay }}: this relay's name, read when each step starts (a rename shows in later steps).
      runRelay: () => relays?.selfName?.() || '',
      selfRelayId: () => self,
      executors: () => executors,
      // A refused file stops the step with the refusal's code.
      localPathFor: async (ref, where) => measuredInput(ref, where, where.ctx ? await inputRoots(where.ctx) : null, { folders: true }),
      attachableImages: async (inputs, ctx) => {
        const { images, refused } = await fileCopy.attachableImages({ runId: ctx.run.id, stepId: ctx.step.id, ports: stepInputPorts(ctx), inputs, roots: await inputRoots(ctx) });
        // Every refused image fails the step with its own code, never dropped.
        if (refused.length) throw Object.assign(new Error(refused.map((item) => item.message).join('; ')), { code: refused[0].code });
        return images.map(({ path: imagePath, mime, bytes }) => ({ path: imagePath, mime, bytes }));
      },
      // The image segment (pipeline-image-segment.mjs). Without an image spend there is no relay cap to stop at,
      // as for imageLimits; the run's own limits still hold.
      image: { imageHold, imageSpend, db, files, ownPresets: ownImagePresets, resolveSessionStateRoot, logger },
      // The audio segment (pipeline-audio-segment.mjs): its clips and the audio cap, as the image segment's.
      audio: typeof openAISettings === 'function' ? {
        audioHold: createPipelineImageHold({
          imageLimits: createPipelineImageLimits({ db, imageSpend: audioSpend, billing: OPENAI_AUDIO_BOOKING_BILLING, names: PIPELINE_AUDIO_LIMITS, logger }),
          pipelines: service,
          stopRun: (runId, options) => engine.controlRun(runId, options),
          db,
          selfRelayId: () => self,
          what: AUDIO_HOLD_KIND,
          cap: { code: OPENAI_AUDIO_DAILY_CAP_REACHED_CODE, label: 'audio' },
          logger,
        }),
        audioSpend,
        openAISettings,
        runDir: (runId) => pipelineRunDir(dataDir, runId),
        files,
        logger,
      } : null,
    });
    relayEvents?.usePipelineBus?.({ bus, watches: (conversationId) => engine.watches(conversationId) });
    relayEvents?.usePipelines?.({
      resolve: (ref) => {
        const found = service.read(ref);
        return found?.id ? { id: found.id } : null;
      },
    });
    triggers = createPipelineTriggers({ db, engine: () => engine, pipelines: () => service, schedules, liveConversationId, logger });
    schedules()?.usePipelines?.({ fire: (firing) => triggers.fireSchedule(firing), runState: (runId) => triggers.runState(runId) });
    relayEvents?.observeEvents?.((event) => later(() => {
      try { triggers.observe(event); } catch (error) { logger?.warn?.(`[pipelines] event trigger failed: ${error?.message || error}`); }
    }));
    // Where a step's run inputs may lie: its session's working directory (as it will be) and the run's directory.
    const rootsOf = new WeakMap();
    async function inputRoots(ctx) {
      if (!rootsOf.has(ctx)) rootsOf.set(ctx, [await executors.plannedCwd(ctx), text(dataDir) ? pipelineRunDir(dataDir, ctx.run.id) : ''].filter(Boolean));
      return rootsOf.get(ctx);
    }
    /**
     * A file of this relay at a step's input, as it goes on: its registry row's values (a run input's file
     * no step handed on is registered here, inside `roots` only), checked against the port that takes it;
     * never the claims. `folders`: a folder port takes a folder of the run as its row has it, and one named
     * by path inside `roots` (as a file is) at its real path (its count unknown, so a port that limits it
     * refuses it); another relay's folder is refused (no relay hands one on). A refusal throws its code.
     */
    async function measuredInput(ref, { run, step, ctx, port, idx, list }, roots, { folders = false } = {}) {
      const named = stepInputPorts(ctx).find((entry) => entry.name === port) || {};
      const folder = folders && (list ? listItemPort(named) : named)?.type === 'folder';
      // Another relay's folder: no relay copies or hands one on, and its path would be read here unchecked.
      if (folder && !files.isLocal(ref.relay)) throw Object.assign(new Error(`input ${list ? `${port} item ${idx + 1}` : port}: ${text(ref.path)} of relay ${text(ref.relay)} ${PIPELINE_FILE_COPY_CODES.folder}`), { code: 'folder' });
      if (folder && !text(ref.fileId)) {
        const seen = fileCopy.inputFolder(ref, { roots, input: { port, idx, list } });
        if (!seen.ok) throw Object.assign(new Error(seen.message), { code: seen.code });
        ref = { ...ref, path: seen.path };
      }
      if (folder && !text(ref.fileId) && portConstraints(list ? listItemPort(named) : named).minFiles === undefined) return ref;
      const got = folder ? { ok: true, path: ref.path, fileId: ref.fileId } : await fileCopy.localPathFor(ref, { runId: run?.id, stepId: step?.id, roots, input: port ? { port, idx, list } : null });
      if (!got?.ok) throw Object.assign(new Error(got?.message || 'the input file could not be read'), { code: got?.code || 'input_file' });
      const item = list ? listItemPort(named) : named;
      const checked = files.checkFileRef({ ...ref, path: got.path, fileId: got.fileId }, item?.type ? item : { type: 'file' }, { runId: run?.id, at: `input ${list ? `${port} item ${idx + 1}` : port}` });
      if (checked.problems.length) throw Object.assign(new Error(checked.problems.map((problem) => problem.message).join('; ')), { code: checked.problems[0].code });
      return checked.ref;
    }
    /**
     * A script step's inputs before it starts (pipeline-scripts.mjs checkInputs): this relay's files
     * measured, inside the script's confined working directory (`cwd`, when it runs here) and the run's
     * directory. Another relay's file at a script that runs here is copied and checked, as at an agent
     * step, and its folder refused; at a script that runs elsewhere (`cwd` null) it goes on unchanged,
     * placed and checked there. `ports`: the step's.
     */
    async function scriptInputs({ ctx, cwd = null }) {
      const runDir = text(dataDir) ? pipelineRunDir(dataDir, ctx.run.id) : '';
      let roots = [runDir].filter(Boolean);
      if (cwd !== null) {
        const place = await confineCwd(pipelineRoot(), cwd);
        if (!place.ok) return place;
        roots = [place.dir, ...roots];
      }
      try {
        const inputs = await localInputs(ctx, (ref, where) => (cwd !== null || files.isLocal(ref.relay) ? measuredInput(ref, where, roots, { folders: true }) : ref));
        return { ok: true, inputs, ports: stepInputPorts(ctx) };
      } catch (error) {
        return { ok: false, code: error?.code || 'input_file', message: String(error?.message || error) };
      }
    }
    built = { service, engine, bus, triggers, resources, scripts, files, fileCopy, imageLimits, executors, cases, laterCancels, relaySeen, remoteCalls };
    return built;
  }

  // The working directory of a step's session on this relay, else of its
  // script run here ('' elsewhere or without one).
  function stepCwd(step) {
    const relay = text(step?.relay);
    if (relay && relay !== 'this' && relay !== text(selfRelayId()) && relay !== text(relays?.selfName?.())) return '';
    const id = text(step?.conversationId);
    if (!id) {
      scriptCwdSql ??= db.prepare('SELECT handler_json FROM pipeline_steps WHERE id = ?');
      let state = {};
      try { state = JSON.parse(scriptCwdSql.get(text(step?.id))?.handler_json || '{}'); } catch {}
      return state?.where === 'here' ? text(state.cwd) : '';
    }
    cwdSql ??= db.prepare('SELECT runtime_workspace_root_path AS runtime, configured_workspace_root_path AS configured FROM conversations WHERE id = ?');
    const row = cwdSql.get(liveConversationId(id)) || {};
    return text(row.runtime) || text(row.configured);
  }

  // Does the relay `relayId` (a paired relay calling the peer file routes) run a step of the run?
  function runTouches(engine, runId, relayId) {
    const id = text(relayId).toLowerCase();
    if (!id) return false;
    let entry = null;
    try { entry = relays?.get?.(relayId) || (relays?.list?.() || []).find((item) => item.relayId === relayId) || null; } catch {}
    const names = new Set([id, text(entry?.name).toLowerCase()].filter(Boolean));
    let steps = [];
    try { steps = engine.readRun(runId)?.steps || []; } catch {}
    return steps.some((step) => names.has(text(step.relay).toLowerCase()));
  }

  function close() {
    // The relay stops: the gateway's stdio children end with it (core.close() kills them at once).
    gatewayDisposed = true;
    const closing = gateway;
    gateway = null;
    try { void closing?.close().catch(() => {}); } catch {}
    built?.remoteCalls?.close();
    built?.laterCancels?.close();
    built?.scripts.close();
    built?.executors.close();
    built?.cases?.close();
    built?.engine.close();
    built?.files.close();
  }

  const parts = {
    service: () => current().service,
    engine: () => current().engine,
    bus: () => current().bus,
    triggers: () => current().triggers,
    /** After a storage hold: every live run's scheduler runs again (what waited starts). */
    poke: () => built?.engine?.poke(),
    /** run_pipeline's waits on a run's end or hold (pipeline-run-waiter.mjs). */
    runWaiter: () => runWaiter,
    /** The relay's data directory (a step's run log is under it), or null. */
    dataDir: () => dataDir || null,
    /** The sessions' grants per pipeline (pipeline-grants.mjs). */
    grants: () => currentGrants(),
    /** This relay's id (the home of the pipelines kept here). */
    selfRelayId: () => text(selfRelayId()),
    /** Is the conversation on this relay (a row, archived or not)? */
    hasConversation(id) {
      if (!db || !text(id)) return false;
      conversationSql ??= db.prepare('SELECT 1 FROM conversations WHERE id = ?');
      return !!conversationSql.get(text(id));
    },
    resources: () => current().resources,
    scripts: () => current().scripts,
    /** The runs' files (pipeline-files.mjs) and the pipelines' image limits (pipeline-image-limits.mjs). */
    files: () => current().files,
    imageLimits: () => current().imageLimits,
    executors: () => current().executors,
    /** The peer file routes' side of the file copy (remote-relay-routes `pipelineFileCopy`). */
    fileCopy: {
      peerStat: (...args) => current().fileCopy.peerStat(...args),
      peerOpen: (...args) => current().fileCopy.peerOpen(...args),
    },
    /** The script call of paired relays and the GPU switch (pipeline-script-routes.mjs). */
    registerScriptRoutes(app, { auth, remoteRelayInbound = null } = {}) {
      registerPipelineScriptRoutes(app, { auth, scripts: () => current().scripts, remoteRelayInbound, logger });
    },
    /** The relay secret service (names only leave it), or null without a database. */
    secrets,
    /** The MCP server registry, or null without a database. */
    mcpServers,
    /** The running MCP gateway, or null while no server is enabled (or without a database, a data folder or the token check). */
    mcpGateway,
    /** The running gateway's health state for server `name` ('down', 'ok', ...), or null while none runs. */
    mcpHealthOf: (name) => gateway?.health(name)?.state ?? null,
    /** A conversation that is archived, deleted or purged: the running gateway ends its upstream sessions; nothing while none runs. */
    dropMcpConversation: (id) => { gateway?.dropConversation(id); },
    /** A gateway that does not listen, for one Test while none runs (its caller closes it), or null. */
    mcpTestGateway: newMcpGateway,
    /** Boot and each registry change: the gateway runs while a server is enabled (resolves its port; 0 when off). */
    startMcpGateway: syncMcpGateway,
    /** A worker delivery's `mcpGateway` for a session ({ url, token, servers } or null; session-delivery.mjs). */
    mcpDeliveryFor: typeof mintGatewayToken === 'function'
      ? createMcpSessionDelivery({ gateway: mcpGateway, registry: mcpServers, mintToken: mintGatewayToken })
      : () => null,
    /** The owner's switches "Agents may manage MCP servers" and "… add local servers" (mcp-agent-access.mjs), or null. */
    mcpAgentAccess: mcpAccess,
    /** The Inbox notices of agent changes to MCP servers (mcp-agent-changes.mjs), or null. */
    mcpAgentChanges: mcpChanges,
    /** Settings → Pipeline folder (pipeline-root.mjs), or null when the parts got no config. */
    pipelineRoot: () => rootSetting,
    /**
     * The pairing a session's pipeline step belongs to, when a paired
     * relay's executor made it (EXE-PAIRED): its pipeline_ref and the
     * verified origin of that pairing's key, `{ entryId, relayId, epoch }`;
     * else null (a session of this relay's own pipelines included).
     */
    stepHome(id) {
      if (!db || !text(id)) return null;
      let row = null;
      try {
        stepHomeSql ??= db.prepare('SELECT pipeline_ref_json, origin_json FROM conversations WHERE id = ?');
        row = stepHomeSql.get(text(id));
      } catch {
        return null;
      }
      if (!readPipelineSessionRef(row?.pipeline_ref_json)) return null;
      const origin = parseRemoteRelayOriginJson(row.origin_json);
      if (!origin || origin.local === true || origin.verified !== true || !text(origin.entryId)) return null;
      return { entryId: text(origin.entryId), relayId: text(origin.relayId), epoch: Number(origin.epoch) || 0 };
    },
    /**
     * Boot: the runs left running go on (their steps' sessions read again),
     * then the schedule rows follow the pipelines' texts (before any timer fires).
     * With no relay id stored yet no pipeline can be here: nothing is built
     * and nothing written; the first use makes the id and the parts.
     */
    recover() {
      if (typeof peekSelfRelayId === 'function' && !text(peekSelfRelayId())) return { restored: 0 };
      let recovered = 0;
      try {
        recovered = current().engine.recover();
      } catch (error) {
        logger?.warn?.(`[pipelines] runs not recovered: ${error?.message || error}`);
      }
      // The open maintainer cases' give-up clocks (after the engine re-asked their deferred cards).
      try {
        current().cases.start();
      } catch (error) {
        logger?.warn?.(`[pipelines] maintainer cases not resumed: ${error?.message || error}`);
      }
      try {
        current().triggers.syncAll();
      } catch (error) {
        logger?.warn?.(`[pipelines] schedules not synced: ${error?.message || error}`);
      }
      // Files still being hashed when the relay stopped are hashed again.
      try {
        current().files.resume();
      } catch (error) {
        logger?.warn?.(`[pipelines] files not resumed: ${error?.message || error}`);
      }
      return recovered;
    },
    /** relay-ask-service onSystemAnswer for a `pipeline_hold`, `pipeline_gate` or `pipeline_stall` card; a `pipeline_maintainer` card is the maintainer's. */
    cardAnswered: (ask) => {
      if (ask?.system === PIPELINE_MAINTAINER_SYSTEM) return db ? currentMaintainer().answerCard(ask) : false;
      if (ask?.system === PIPELINE_ACCESS_CARD_SYSTEM) return db ? current().service.accessCardAnswered(ask) : false;
      return built ? built.engine.answerCard(ask) : false;
    },
    /** relay-ask-service onSystemClosed: a pipeline card cancelled with its session. */
    cardClosed: (ask) => {
      if (ask?.system === PIPELINE_MAINTAINER_SYSTEM) return db ? currentMaintainer().cardClosed(ask) : false;
      if (ask?.system === PIPELINE_ACCESS_CARD_SYSTEM) return db ? current().service.accessCardClosed(ask) : false;
      return built ? built.engine.cardCancelled(ask) : false;
    },
    /** The pipelines' maintainers: Allow, rights, cases (pipeline-maintainer.mjs). */
    maintainer: () => currentMaintainer(),
    /** The maintainer's open and closed cases, close_case (pipeline-maintainer-cases.mjs). */
    cases: () => current().cases,
    /** Compaction: a step's session continues in `to`. */
    sessionMoved(from, to) {
      try { relayEvents?.noteSessionMoved?.(from, to); } catch {}
      // Its pipeline grants go with it.
      try { if (db) currentGrants().carry(from, to); } catch {}
    },
    close,
    /** Relay shutdown (server-runtime's dispose list): the scripts this relay runs end with it. */
    dispose: close,
  };
  /** relay_tool's MCP family for this relay's own agents (the dispatcher's delegate). */
  parts.mcpAgentTool = createMcpAgentTool({
    db, registry: mcpServers, access: mcpAccess, changes: mcpChanges, gateway: mcpGateway, testGateway: newMcpGateway,
    hasConversation: (id) => parts.hasConversation(id), selfName: () => relays?.selfName?.() || '', secrets, logger,
  });
  return parts;
}
