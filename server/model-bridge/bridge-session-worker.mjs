#!/usr/bin/env node
// Session worker of a bridge kind ('openai-api', 'gemini'): the Claude session
// worker with its CLI pointed at a model bridge this worker runs on
// 127.0.0.1 (bridge-server.mjs), whose adapter talks to the vendor.
//
// The relay's launch puts the vendor key in MODEL_BRIDGE_API_KEY (through the
// owner-only secret file under tmux), the kind in
// COPILOT_WEB_RELAY_WORKER_KIND, and the kind's Claude Code state folder in
// MODEL_BRIDGE_CLAUDE_CONFIG_DIR. The key is read once and taken out of this
// process's environment before anything spawns: only the adapter holds it.
// The CLI gets the bridge's address and its per-worker token instead.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isModelBridgeProviderType, modelBridgeProvider } from '../../shared/model-bridge-providers.mjs';
import { loadAgentToken, resolveRelayServerUrl } from '../../shared/worker-runtime/config-loader.mjs';
import { createApiClient } from '../../shared/worker-runtime/api-client.mjs';
import { createSpendCapCheck } from '../openai-codex-worker/codex-usage.mjs';
import { installWorkerLogFile, installWorkerLogRedaction } from '../../shared/worker-runtime/worker-log-file.mjs';
import { isMainModule } from '../../shared/worker-runtime/is-main-module.mjs';
import { runClaudeSessionWorker } from '../claude-worker/claude-session-worker-main.mjs';
import './adapters.mjs';
import { createBridgeAdapter } from './bridge-adapter.mjs';
import { createBridgeClaudeBackend } from './bridge-claude-backend.mjs';
import { createBridgeToken, startModelBridge } from './bridge-server.mjs';
import { modelBridgeSidecarPath } from './bridge-paths.mjs';
import { createSignatureSidecar } from './signature-carriage.mjs';
import { createBridgeUsageLedger } from './usage-ledger.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Takes the worker's bridge settings out of `env` (the key leaves it). */
export function takeModelBridgeWorkerEnv(env = process.env) {
  const kind = String(env.COPILOT_WEB_RELAY_WORKER_KIND || '').trim();
  const apiKey = String(env.MODEL_BRIDGE_API_KEY || '').trim();
  const settings = {
    kind,
    apiKey,
    model: String(env.MODEL_BRIDGE_RELAY_MODEL || '').trim(),
    baseUrl: String(env.MODEL_BRIDGE_BASE_URL || '').trim(),
    configDir: String(env.MODEL_BRIDGE_CLAUDE_CONFIG_DIR || '').trim(),
    levers: String(env.MODEL_BRIDGE_LEVERS || '').trim(),
  };
  delete env.MODEL_BRIDGE_API_KEY;
  delete env.MODEL_BRIDGE_LEVERS;
  // No Google client in this process or below it may pick up other
  // credentials (a key, application default credentials, a project), an
  // endpoint or the Vertex switch from the host (GEMINI_API_KEY and the
  // GOOGLE_* variables @google/genai reads), and no OpenAI one another
  // endpoint, account, header or log setting (OPENAI_CUSTOM_HEADERS and
  // OPENAI_LOG have no opt-out in the SDK).
  for (const key of Object.keys(env)) if (/^(GOOGLE_|GEMINI_|OPENAI_)/.test(key)) delete env[key];
  return settings;
}

function sessionIdFrom(argv = process.argv, env = process.env) {
  const index = argv.indexOf('--session-id');
  if (index !== -1 && argv[index + 1]) return String(argv[index + 1]).trim();
  const inline = argv.find((arg) => String(arg || '').startsWith('--session-id='));
  if (inline) return String(inline.split('=')[1] || '').trim();
  return String(env.SESSION_ID || '').trim();
}

/**
 * Starts the bridge and returns the Claude backend that points the CLI at it.
 * Exported for the tests; the entry below runs it with the process's env.
 */
export async function startModelBridgeWorker({ settings, sessionId, adapter = null, log = () => {}, api = null, spendCap = true }) {
  const { kind, apiKey, configDir } = settings;
  if (!isModelBridgeProviderType(kind)) throw new Error(`model-bridge: not a bridge kind: ${kind || '(none)'}`);
  if (!apiKey) throw new Error(`${kind}-api-key-not-configured`);
  if (!configDir) throw new Error(`${kind}-config-dir-not-configured`);
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(configDir, 0o700); } catch {}
  const sidecarFile = modelBridgeSidecarPath(configDir, sessionId);
  const sidecar = createSignatureSidecar({ file: sidecarFile || null });
  const bridgeAdapter = adapter || createBridgeAdapter(kind, {
    apiKey,
    baseUrl: settings.baseUrl,
    defaultModel: settings.model,
  });
  const token = createBridgeToken();
  const ledger = createBridgeUsageLedger({ provider: kind });
  // A provider with a monthly cap (OpenAI: one cap over its key's paths) is
  // checked before every message; without the relay client nothing can be
  // checked, and the worker does not start. `spendCap: false` is for callers
  // with no relay to ask (openai-api-backend.mjs's scripts).
  const capped = spendCap !== false && Boolean(modelBridgeProvider(kind)?.settings?.monthlyCapUsd);
  if (capped && typeof api !== 'function') throw new Error(`${kind}-spend-cap-check-unavailable`);
  const bridge = await startModelBridge({
    adapter: bridgeAdapter,
    token,
    sidecar,
    secrets: [apiKey, token],
    onRequest: ({ method, path, status }) => { if (status >= 400) log(`bridge ${method} ${path} -> ${status}`); },
    onUsage: (call) => ledger.record(call),
    beforeMessage: capped ? createSpendCapCheck({ workerKind: kind, api, unbookedUsd: (month) => ledger.unbookedUsd(month) }) : null,
  });
  const catalog = bridgeAdapter.catalog || {};
  const backend = createBridgeClaudeBackend({
    kind,
    bridge,
    configDir,
    catalog: { ...catalog, defaultModel: settings.model || catalog.defaultModel },
    maxContextTokens: catalog.maxContextTokens ?? null,
    levers: settings.levers,
    ledger,
  });
  return { backend, bridge, sidecar, ledger };
}

async function main() {
  installWorkerLogFile();
  const settings = takeModelBridgeWorkerEnv(process.env);
  const logTag = `${settings.kind || 'bridge'}-worker`;
  const dbg = (...parts) => console.log(`[${logTag} ${new Date().toISOString()}]`, ...parts);
  const sessionId = sessionIdFrom();
  const configPath = String(process.env.COPILOT_WEB_RELAY_CONFIG || '').trim() || path.resolve(__dirname, '..', 'config.json');
  // The relay client of the spend cap check, as the Claude worker below builds its own.
  const api = createApiClient({
    serverUrl: resolveRelayServerUrl({ configPath }),
    token: loadAgentToken({ env: process.env, configPath, conversationId: sessionId }),
    getHeaders: () => ({
      'X-Relay-Process-Pid': String(process.pid),
      'X-Relay-Parent-Pid': String(process.ppid),
      'X-Relay-Session-Id': sessionId,
      'X-Relay-Conversation-Id': sessionId,
    }),
  });
  const { backend, bridge } = await startModelBridgeWorker({ settings, sessionId, log: dbg, api });
  // Neither the key nor the bridge token shows in this worker's console or
  // log, whatever the CLI or the agent prints.
  installWorkerLogRedaction({ secrets: [settings.apiKey, bridge.token] });
  // The worker reads the CLI's state too (the transcript a resume needs): it
  // looks where its CLI writes, never in the host's ~/.claude.
  process.env.CLAUDE_CONFIG_DIR = backend.configDir;
  const stop = () => { try { bridge.close(); } catch {} };
  process.once('exit', stop);
  await runClaudeSessionWorker({
    logTag,
    workerName: `${settings.kind}-session-worker`,
    defaultModel: settings.model || backend.defaultModel,
    backend,
  });
}

// The path-based main guard lives in shared/worker-runtime/is-main-module.mjs
// (the Codex worker uses it too); exported here as before.
export { isMainModule };

if (isMainModule(import.meta.url)) {
  main().catch((error) => {
    console.error('model-bridge-session-worker fatal:', error?.stack || error?.message || error);
    process.exit(1);
  });
}
