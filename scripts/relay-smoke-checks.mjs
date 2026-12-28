// The checks of scripts/relay-smoke.mjs, each a function over a relay client
// (`call(method, route, body) → { status, json, text }`) and the result
// table, so the unit tests drive them against a fake relay. The driver
// starts the relays and hands the clients in.
//
// Which kinds are checked comes from the relay's own registries, never a
// hand list here: the worker kinds the launch service knows
// (NODE_WORKER_DESCRIPTORS), of those the ones that run the Claude runner on
// the Claude SDK (agentSdkForWorkerKind), and of the model-bridge kinds only
// those with a catalog row (a bridge kind without one has no settings route
// and no models yet).

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { FAIL, PASS, SKIP } from './relay-smoke-lib.mjs';
import { MODEL_BRIDGE_PROVIDERS, OPENAI_API_PROVIDER_TYPE, isModelBridgeProviderType } from '../shared/model-bridge-providers.mjs';
import { modelBridgeCatalog, modelBridgeKeyShape } from '../shared/model-bridge-catalogs.mjs';
import { OPENAI_BRIDGE_CHATS_SETTING } from '../shared/openai-bridge-chats.mjs';
import { DEFAULT_DEEPSEEK_MODEL, DEEPSEEK_PROVIDER_TYPE } from '../shared/deepseek-models.mjs';
import { NODE_WORKER_DESCRIPTORS, agentSdkForWorkerKind } from '../server/services/session-worker-launch-service.mjs';
import { CLAUDE_API_ENABLED_SETTING_KEY, CLAUDE_API_KEY_SETTING_KEY, CLAUDE_API_PROVIDER_TYPE } from '../server/services/claude-api-settings-service.mjs';
import { DEEPSEEK_API_KEY_SETTING_KEY, DEEPSEEK_BASE_URL_SETTING_KEY, DEEPSEEK_ENABLED_SETTING_KEY } from '../server/services/deepseek-settings-service.mjs';
import { resolveDatabaseFile } from '../server/services/database-file.mjs';
import { CONTINUATION_PROVIDER_TYPES } from '../server/routes/messages-worker-output-routes.mjs';

export const LIVE_CHECKS = Object.freeze(['session', 'turn', 'steer', 'lingering', 'relay-tool']);
const SUBSCRIPTION_KIND = 'claude';
const sleepFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ─── Kinds and their credentials, from the registries ───────────────────────

/** Every worker kind the launch service starts, with its entry file under `root`. */
export function workerEntries(root, { descriptors = NODE_WORKER_DESCRIPTORS } = {}) {
  const env = { COPILOT_WEB_RELAY_ROOT: root };
  const byFile = new Map();
  for (const [kind, descriptor] of Object.entries(descriptors)) {
    const file = descriptor.resolveScriptPath({ ...env, COPILOT_WEB_RELAY_WORKER_KIND: kind });
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file).push(kind);
  }
  return [...byFile].map(([file, kinds]) => ({ file, kinds }));
}

/**
 * The provider kinds the live part runs: worker kinds on the Claude SDK
 * (subscription, API key, DeepSeek, the bridge's), a bridge kind only once
 * it has a catalog row.
 */
export function liveKinds({ descriptors = NODE_WORKER_DESCRIPTORS, sdkOf = agentSdkForWorkerKind, catalogOf = modelBridgeCatalog } = {}) {
  return Object.keys(descriptors).filter((kind) => sdkOf(kind) === 'claude' && (!isModelBridgeProviderType(kind) || !!catalogOf(kind)));
}

// Where a placeholder key's provider calls go (model discovery on save, a
// turn): a closed port on this machine, so no placeholder reaches a provider.
export const DEAD_BASE_URL = 'http://127.0.0.1:9';

/**
 * How a kind gets its credential in a relay: the app_settings row of its
 * key, its settings route and the body that saves a key. The subscription
 * kind has no key (a CLI login): its route only switches the provider on.
 */
export function credentialSpec(kind) {
  if (kind === SUBSCRIPTION_KIND) return { settingKey: null, route: '/api/settings/claude', fake: {}, enable: { enabled: true } };
  if (kind === CLAUDE_API_PROVIDER_TYPE) return { settingKey: CLAUDE_API_KEY_SETTING_KEY, enabledKey: CLAUDE_API_ENABLED_SETTING_KEY, route: '/api/settings/claude-api', fake: { apiKey: fakeKey('sk-ant-api03-') } };
  if (kind === DEEPSEEK_PROVIDER_TYPE) return { settingKey: DEEPSEEK_API_KEY_SETTING_KEY, enabledKey: DEEPSEEK_ENABLED_SETTING_KEY, baseUrlKey: DEEPSEEK_BASE_URL_SETTING_KEY, route: '/api/settings/deepseek', fake: { apiKey: fakeKey('sk-'), baseUrl: DEAD_BASE_URL } };
  const bridge = MODEL_BRIDGE_PROVIDERS[kind];
  if (bridge) {
    return {
      settingKey: bridge.settings.apiKey, enabledKey: bridge.settings.enabled, baseUrlKey: bridge.settings.baseUrl, route: `/api/settings/${kind}`,
      fake: { apiKey: bridgeFakeKey(kind), baseUrl: DEAD_BASE_URL }, enable: { enabled: true },
      ...(kind === OPENAI_API_PROVIDER_TYPE ? { switches: [OPENAI_BRIDGE_CHATS_SWITCH] } : {}),
    };
  }
  return { settingKey: null, route: null, fake: null };
}

/**
 * The app_settings rows a kind's placeholder key takes when its settings
 * route cannot save it (a route that answers 501): the rows a real relay's
 * route writes, so the bootstrap and binding behind it can still be checked.
 * A placeholder only, never a real key.
 */
export function placeholderRows(kind) {
  const spec = credentialSpec(kind);
  if (!spec?.settingKey) return {};
  return {
    [spec.settingKey]: spec.fake.apiKey,
    ...(spec.enabledKey ? { [spec.enabledKey]: 'true' } : {}),
    ...(spec.baseUrlKey && spec.fake.baseUrl ? { [spec.baseUrlKey]: spec.fake.baseUrl } : {}),
    ...Object.fromEntries((spec.switches || []).map((each) => each.row)),
  };
}

/**
 * Switches a kind needs on before a new chat of it may start, beyond its own
 * settings route: new openai-api (bridge) chats need the Features flag.
 * `row` is what the route writes, for the fallback when it cannot be saved.
 */
export const OPENAI_BRIDGE_CHATS_SWITCH = Object.freeze({
  route: '/api/settings/openai-codex',
  body: Object.freeze({ bridgeChats: true }),
  row: Object.freeze([OPENAI_BRIDGE_CHATS_SETTING, 'true']),
});

// The placeholder prefixes a provider's key may take (OpenAI-style, Google).
const FAKE_KEY_PREFIXES = ['sk-', 'AIza'];

/**
 * A bridge kind's placeholder: a fake key in that provider's own shape (its
 * catalog's key rule), so its settings route takes it; else the sk- shape.
 */
export function bridgeFakeKey(kind, { shapeOf = modelBridgeKeyShape } = {}) {
  const keys = FAKE_KEY_PREFIXES.map((prefix) => fakeKey(prefix));
  return keys.find((key) => shapeOf(kind, key) === 'ok') || keys[0];
}

// A placeholder of the key's shape, plainly no key (and redacted as one).
function fakeKey(prefix) {
  return `${prefix}relaysmokeFAKEnotakey${'0'.repeat(12)}`;
}

/** The cheapest model of a kind, from its own table. */
export function cheapModel(kind) {
  if (kind === DEEPSEEK_PROVIDER_TYPE) return DEFAULT_DEEPSEEK_MODEL;
  const catalog = modelBridgeCatalog(kind);
  if (catalog) return catalog.helperModel || catalog.defaultModel;
  return 'haiku';
}

/** The hint a missing continuation gets when the relay's list leaves the kind out. */
export function continuationHint(kind, list = CONTINUATION_PROVIDER_TYPES) {
  return list.has(kind) ? '' : ` (hint: ${kind} is missing from CONTINUATION_PROVIDER_TYPES in server/routes/messages-worker-output-routes.mjs)`;
}

// ─── Static: routes ────────────────────────────────────────────────────────

// POST routes that reach past the scratch relay (the Windows autostart, a
// browser link, a pairing) or rewrite every session's state; never posted.
export const POST_DENYLIST = Object.freeze([
  '/api/settings/windows-autostart',
  '/api/settings/browser-link',
  '/api/settings/remote-relays',
  '/api/settings/default-session-workspace-root',
  '/api/settings/tools/apply-to-sessions',
]);
// GET routes that stream, wait or act (a GET that does something).
const GET_DENY = [/\/events\b/, /\/stream\b/, /\/sse\b/, /\/wait\b/, /\/download\b/, /^\/api\/relay\/shutdown$/, /\/login\b/, /\/logout\b/, /\/oauth\b/];

/** The probe's routes to call: parameterless GETs under /api, and the settings POSTs not denied. */
export function routesToProbe(routes) {
  const seen = new Set();
  const out = [];
  for (const route of routes || []) {
    const method = String(route.method || '').toUpperCase();
    const p = String(route.path || '');
    if (!p.startsWith('/api/') || p.includes(':') || p.includes('*')) continue;
    let take = false;
    if (method === 'GET') take = !GET_DENY.some((rx) => rx.test(p));
    else if (method === 'POST') take = p.startsWith('/api/settings/') && !POST_DENYLIST.includes(p);
    const key = `${method} ${p}`;
    if (take && !seen.has(key)) { seen.add(key); out.push({ method, path: p }); }
  }
  return out;
}

const MISSING_SERVICE = /\b(unavailable|service missing|not available on this relay|not wired)\b/i;

/** Whether an answer says a service never reached the route. */
export function isServiceMissing(answer) {
  if (answer.status === 501) return true;
  return answer.status >= 500 && MISSING_SERVICE.test(String(answer.text || ''));
}

/** Calls every route to probe; one FAIL per missing service, one PASS line for the rest. */
export async function checkRoutes(client, routes, results) {
  const probed = routesToProbe(routes);
  if (!probed.length) {
    results.add('relay', 'routes', FAIL, 'the probe recorded no routes');
    return;
  }
  let failed = 0;
  for (const route of probed) {
    let answer;
    try {
      answer = await client.call(route.method, route.path, route.method === 'POST' ? {} : undefined);
    } catch (error) {
      answer = { status: 0, text: String(error?.message || error) };
    }
    if (isServiceMissing(answer)) {
      failed += 1;
      const said = (() => { try { return JSON.parse(answer.text)?.error || ''; } catch { return ''; } })();
      results.add('relay', `route ${route.method} ${route.path}`, FAIL, `HTTP ${answer.status}${said ? `: ${said}` : ''}`);
    }
  }
  if (!failed) results.add('relay', 'routes', PASS, `${probed.length} routes answered, none 501 or service missing`);
}

// ─── Static: workers started by their file path ───────────────────────────

/**
 * Starts `node <file>` with no session id and waits up to `timeoutMs`: a
 * worker that reached its main fails fast (missing --session-id, a fatal
 * error) with a non-zero exit and output. Exit 0 with nothing said means its
 * main never ran.
 */
export function startWorkerByPath(file, { env, cwd, timeoutMs = 20_000, execPath = process.execPath, spawnImpl = spawn } = {}) {
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    const child = spawnImpl(execPath, [file], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...result, output: output.slice(-2000) });
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish({ code: null, timedOut: true });
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => { output += chunk; });
    child.stderr?.on('data', (chunk) => { output += chunk; });
    child.on('error', (error) => finish({ code: null, error: String(error?.message || error) }));
    child.on('close', (code, signal) => finish({ code, signal }));
  });
}

/** Judges one start: PASS only for a non-zero exit with output, in time. */
export function judgeWorkerStart(result) {
  if (result.error) return { status: FAIL, reason: `did not start: ${result.error}` };
  if (result.timedOut) return { status: FAIL, reason: 'still running after the timeout without a session id' };
  const said = String(result.output || '').trim();
  if (result.code === 0) return { status: FAIL, reason: said ? `exit 0: ${said.split('\n')[0]}` : 'exit 0 with no output: its main never ran' };
  if (!said) return { status: FAIL, reason: `exit ${result.code} with no output` };
  // Node's footer of an uncaught exception: the file threw while loading,
  // before any main of its own could answer.
  if (/^Node\.js v\d+/m.test(said)) {
    const thrown = said.split('\n').find((line) => /^[A-Za-z]*Error\b|^Error:/.test(line.trim())) || 'an uncaught exception';
    return { status: FAIL, reason: `crashed while loading, before its main: ${thrown.trim().slice(0, 160)}` };
  }
  const lines = said.split('\n').map((line) => line.trim()).filter(Boolean);
  return { status: PASS, reason: `exit ${result.code}: ${lines.find((line) => /fatal|missing|error/i.test(line)) || lines[0]}` };
}

/**
 * Every worker entry, started by its plain path and through `linkRoot` (a
 * link to the checkout whose path holds a space: the file URL of such a path
 * differs from the path, as every Windows path does).
 */
export async function checkWorkersByPath({ root, linkRoot, env, results, timeoutMs, start = startWorkerByPath }) {
  for (const { file, kinds } of workerEntries(root)) {
    const relative = path.relative(root, file);
    const variants = [['path', file]];
    if (linkRoot) variants.push(['space-path', path.join(linkRoot, relative)]);
    for (const [variant, target] of variants) {
      const kind = kinds[0];
      const result = await start(target, { env: { ...env, COPILOT_WEB_RELAY_WORKER_KIND: kind }, cwd: root, timeoutMs });
      const verdict = judgeWorkerStart(result);
      results.add(kinds.join('+'), `worker-main ${variant}`, verdict.status, `${relative.split(path.sep).join('/')}: ${verdict.reason}`);
    }
  }
}

// ─── Relay client helpers ──────────────────────────────────────────────────

/** Polls `read()` until `done(value)` or the deadline; the last value either way. */
export async function waitFor(read, done, { timeoutMs, intervalMs = 2000, sleep = sleepFor, now = Date.now } = {}) {
  const deadline = now() + timeoutMs;
  let value = await read();
  while (!done(value) && now() < deadline) {
    await sleep(intervalMs);
    value = await read();
  }
  return { value, ok: !!done(value) };
}

const conversationOf = (client, id) => client.call('GET', `/api/conversation/${encodeURIComponent(id)}`).then((answer) => answer.json || {});
const assistants = (conversation) => (conversation.messages || []).filter((message) => message.role === 'assistant');
const textOf = (message) => String(message?.text ?? message?.content ?? '');
const activitiesOf = (message) => (message?.activities || []).map((activity) => String(activity?.text ?? activity));

async function send(client, conversationId, text) {
  const messageId = crypto.randomUUID();
  const answer = await client.call('POST', '/api/message', { conversationId, text, messageId, relayMode: 'agent' });
  if (answer.status !== 200) throw new Error(`POST /api/message HTTP ${answer.status}`);
  return answer.json?.messageId || messageId;
}

async function replyTo(client, conversationId, messageId, { timeoutMs, sleep }) {
  const { value, ok } = await waitFor(
    () => conversationOf(client, conversationId),
    (conv) => !conv.activeTurn && assistants(conv).some((message) => message.sourceMessageId === messageId),
    { timeoutMs, sleep },
  );
  return { conversation: value, ok, reply: assistants(value).filter((message) => message.sourceMessageId === messageId).pop() || null };
}

/** What a conversation shows of its turn, for a timeout's reason: the turn, its last activity, open questions, the last reply. */
export function turnState(conv = {}) {
  const parts = [`activeTurn ${conv.activeTurn ? 'yes' : 'no'}`];
  if (conv.inFlight) {
    const last = (conv.inFlight.activities || []).map((activity) => String(activity?.text ?? activity)).pop();
    parts.push(`in flight ${conv.inFlight.status || '?'}${last ? `, last activity "${last.slice(0, 80)}"` : ''}`);
  }
  const questions = conv.pendingQuestions || conv.questions?.filter?.((question) => !question.answeredAt) || [];
  if (questions.length) parts.push(`${questions.length} open question(s)`);
  const reply = assistants(conv).pop();
  if (reply) parts.push(`last reply${reply.kind ? ` (${reply.kind})` : ''} "${textOf(reply).replace(/\s+/g, ' ').slice(0, 80)}"`);
  return parts.join(', ');
}

function failureText(reply) {
  const text = textOf(reply);
  return /API Error|Error code: relay\.|turn failed|not configured|401|403|invalid.*key/i.test(text) ? text.slice(0, 160) : '';
}

// ─── Binding and live checks ──────────────────────────────────────────────

const CHEAP_MODEL_HINTS = [/haiku/i, /flash/i, /luna|nano|mini/i];

/** The cheapest-looking id of a model list (strings or { id }): haiku, flash, then the small ones, else the first. */
export function pickCheapest(list) {
  const ids = (list || []).map((entry) => String(entry?.id ?? entry ?? '').trim()).filter(Boolean);
  for (const hint of CHEAP_MODEL_HINTS) {
    const found = ids.find((id) => hint.test(id));
    if (found) return found;
  }
  return ids[0] || null;
}

/**
 * Bootstrap → runtime_sessions.provider_type → the launched worker's kind.
 * Returns the conversation id (or null) for the live checks to go on in.
 */
export async function checkBinding(client, { kind, model, workspace, results, timeoutMs = 90_000, sleep = sleepFor }) {
  const bootstrap = (id) => client.call('POST', '/api/conversation/bootstrap', { providerType: kind, model: id, cwd: workspace, relayMode: 'agent', title: `relay-smoke ${kind}` });
  let boot = await bootstrap(model);
  // A model the relay does not offer: its cheapest of the list it answers.
  if (boot.status === 400 && /_MODEL_UNAVAILABLE$/.test(String(boot.json?.code || '')) && Array.isArray(boot.json?.supportedModels)) {
    const offered = pickCheapest(boot.json.supportedModels);
    if (offered && offered !== model) boot = await bootstrap(offered);
  }
  const conversationId = boot.json?.conversationId || null;
  if (boot.status !== 200 || !conversationId) {
    results.add(kind, 'binding', FAIL, `bootstrap HTTP ${boot.status}: ${boot.json?.code || boot.json?.error || ''}`);
    return null;
  }
  const conv = await conversationOf(client, conversationId);
  const bound = conv.runtimeSession?.providerType || '(none)';
  if (bound !== kind) {
    results.add(kind, 'binding', FAIL, `runtime_sessions.provider_type is ${bound}, not ${kind}`);
    return conversationId;
  }
  const { value: worker } = await waitFor(
    async () => {
      const status = await client.call('GET', '/api/status');
      return (status.json?.sessionWorker?.workers || []).find((entry) => entry?.conversationId === conversationId) || null;
    },
    (entry) => !!entry?.kind,
    { timeoutMs, sleep },
  );
  if (!worker?.kind) results.add(kind, 'binding', FAIL, `bound as ${bound}, but no worker reported its kind in ${Math.round(timeoutMs / 1000)} s`);
  else if (worker.kind !== kind) results.add(kind, 'binding', FAIL, `bound as ${bound}, but the worker launched is ${worker.kind}`);
  else results.add(kind, 'binding', PASS, `provider_type ${bound}, worker ${worker.kind}`);
  return conversationId;
}

/** session, turn, steer, lingering and relay-tool in one conversation. */
export async function checkLive(client, { kind, conversationId, results, timeoutMs = 240_000, lingerMs = 180_000, sleep = sleepFor, nonce = crypto.randomBytes(3).toString('hex') }) {
  if (!conversationId) {
    results.skipAll(kind, LIVE_CHECKS.slice(1), 'no session');
    results.add(kind, 'session', FAIL, 'no session to run in');
    return;
  }
  results.add(kind, 'session', PASS, 'bootstrap 200');
  const step = async (check, body) => {
    try { await body(); } catch (error) { results.add(kind, check, FAIL, String(error?.message || error)); }
  };

  await step('turn', async () => {
    const id = await send(client, conversationId, `Reply with exactly: PONG-${nonce}`);
    const { ok, reply, conversation } = await replyTo(client, conversationId, id, { timeoutMs, sleep });
    if (!ok || !reply) throw new Error(`no reply in ${timeoutMs / 1000} s; ${turnState(conversation)}`);
    const failed = failureText(reply);
    if (failed) throw new Error(`the turn failed: ${failed}`);
    if (!textOf(reply).includes(`PONG-${nonce}`)) throw new Error(`reply lacks PONG-${nonce}: ${textOf(reply).slice(0, 80)}`);
    results.add(kind, 'turn', PASS, 'replied');
  });

  await step('steer', async () => {
    const first = await send(client, conversationId, `Run the shell command \`sleep 25\` in the foreground with your shell tool (not in the background). When it has finished, reply with A-${nonce}.`);
    const running = await waitFor(
      () => conversationOf(client, conversationId),
      (conv) => conv.inFlight?.messageId === first && (conv.inFlight?.activities || []).some((activity) => /sleep/i.test(String(activity?.text ?? activity))),
      { timeoutMs: 120_000, sleep, intervalMs: 1000 },
    );
    if (!running.ok) throw new Error(`the turn never ran the sleep, nothing to steer into; ${turnState(running.value)}`);
    const steerId = await send(client, conversationId, `Also put B-${nonce} in your reply.`);
    const { ok, value: conversation } = await waitFor(
      () => conversationOf(client, conversationId),
      (conv) => !conv.activeTurn && assistants(conv).some((message) => message.sourceMessageId === first),
      { timeoutMs, sleep },
    );
    if (!ok) throw new Error(`no reply in ${timeoutMs / 1000} s; ${turnState(conversation)}`);
    const replies = assistants(conversation);
    const steerReply = replies.filter((message) => message.sourceMessageId === steerId).pop() || null;
    const firstReply = replies.filter((message) => message.sourceMessageId === first).pop();
    if (steerReply && !['folded', 'absorbed', 'answered-elsewhere'].includes(steerReply.kind)) {
      throw new Error(`the steer got a turn of its own (kind ${steerReply.kind || 'none'}), not steered in`);
    }
    if (!replies.some((message) => textOf(message).includes(`B-${nonce}`))) {
      throw new Error(`no reply carries B-${nonce}: ${textOf(firstReply).slice(0, 80)}`);
    }
    results.add(kind, 'steer', PASS, `steered in${steerReply?.kind ? ` (${steerReply.kind})` : ''}`);
  });

  await step('lingering', async () => {
    const id = await send(client, conversationId, `Start the shell command \`sleep 15; echo L-${nonce}\` as a background task (run_in_background), then reply STARTED at once. Do not wait for it.`);
    const { ok, conversation } = await replyTo(client, conversationId, id, { timeoutMs, sleep });
    if (!ok) throw new Error(`no reply in ${timeoutMs / 1000} s; ${turnState(conversation)}`);
    const before = new Set(assistants(conversation).map((message) => message.id));
    const { ok: continued, value } = await waitFor(
      () => conversationOf(client, conversationId),
      (conv) => assistants(conv).some((message) => !before.has(message.id) && message.kind === 'continuation'),
      { timeoutMs: lingerMs, sleep, intervalMs: 3000 },
    );
    if (!continued) throw new Error(`no continuation turn in ${lingerMs / 1000} s after the turn ended${continuationHint(kind)}`);
    const cont = assistants(value).find((message) => !before.has(message.id) && message.kind === 'continuation');
    results.add(kind, 'lingering', PASS, `continuation turn${textOf(cont).includes(`L-${nonce}`) ? ' with the result' : ''}`);
  });

  await step('relay-tool', async () => {
    const id = await send(client, conversationId, 'Call the relay_tool tool with action "list_sessions", relay "this" and limit 1. Then reply with the number of sessions it listed, nothing else.');
    const { ok, reply, conversation } = await replyTo(client, conversationId, id, { timeoutMs, sleep });
    if (!ok || !reply) throw new Error(`no reply in ${timeoutMs / 1000} s; ${turnState(conversation)}`);
    const line = activitiesOf(reply).find((activity) => /relay_tool\)?:?\s*list_sessions/i.test(activity));
    if (!line) throw new Error(`no relay_tool list_sessions in the transcript: ${activitiesOf(reply).slice(0, 3).join(' | ').slice(0, 160)}`);
    if (/error|refused|denied|disabled|are off/i.test(line)) throw new Error(`relay_tool answered an error: ${line.slice(0, 160)}`);
    results.add(kind, 'relay-tool', PASS, 'list_sessions in the transcript');
  });
}

// ─── Credentials ───────────────────────────────────────────────────────────

/**
 * The keys of `kinds` from a relay data folder, read-only: the database is
 * opened with { readonly, fileMustExist } and only the key rows are read.
 * Returns { kind: { value } | { reason } }; a failed open makes every kind
 * "keys source unreadable", never a retry with write access.
 */
export function keysFromDataDir(dataDir, kinds, { openDatabase }) {
  const out = {};
  const wanted = kinds.map((kind) => [kind, credentialSpec(kind)?.settingKey]).filter(([, key]) => key);
  const resolved = resolveDatabaseFile(dataDir);
  const file = resolved.created || resolved.dangling.length ? null : resolved.path;
  let db;
  try {
    if (!file) throw new Error('no database');
    db = openDatabase(file, { readonly: true, fileMustExist: true });
    const read = db.prepare('SELECT value FROM app_settings WHERE key = ?');
    for (const [kind, key] of wanted) {
      const value = String(read.get(key)?.value || '').trim();
      out[kind] = value ? { value, source: 'keys-from' } : { reason: 'no key in the keys source' };
    }
  } catch {
    for (const [kind] of wanted) out[kind] = { reason: 'keys source unreadable' };
  } finally {
    try { db?.close(); } catch {}
  }
  return out;
}

/** `kind=path` key files: the file holds the key alone. */
export function keysFromFiles(entries, { readFile = (file) => fs.readFileSync(file, 'utf8') } = {}) {
  const out = {};
  for (const entry of entries || []) {
    const cut = String(entry).indexOf('=');
    if (cut <= 0) throw new Error('--key-file takes kind=path');
    const kind = entry.slice(0, cut).trim();
    try {
      const value = readFile(entry.slice(cut + 1)).trim();
      out[kind] = value ? { value, source: 'key-file' } : { reason: 'key file empty' };
    } catch {
      out[kind] = { reason: 'key file unreadable' };
    }
  }
  return out;
}

/**
 * The credentials of a run. Under --static-only none is read: no keys
 * source is opened and no key file is read, so only placeholders exist.
 * `readKeysFrom(dir)` and `readKeyFiles(entries)` answer as keysFromDataDir
 * and keysFromFiles do.
 */
export function collectCredentials({ staticOnly, keysFrom, keyFiles, readKeysFrom, readKeyFiles }) {
  if (staticOnly) return {};
  return {
    ...(keysFrom ? readKeysFrom(keysFrom) : {}),
    ...readKeyFiles(keyFiles || []),
  };
}

/** Whether a kind's live checks run: a credential, and not --static-only. */
export function isUsable(entry, { staticOnly }) {
  return !staticOnly && !!(entry?.value || entry?.configDir);
}

/** What the kind's settings route is sent: the real key only when usable, else the placeholder. */
export function credentialBody(kind, entry, { staticOnly }) {
  const spec = credentialSpec(kind);
  return isUsable(entry, { staticOnly }) && entry?.value ? { apiKey: entry.value } : spec?.fake;
}

/**
 * The scratch relay's dead-port pins to drop: only the Claude API one, and
 * only when a real Claude API key will be used.
 */
export function pinsToDrop(credentials, { staticOnly }) {
  return isUsable(credentials[CLAUDE_API_PROVIDER_TYPE], { staticOnly }) && credentials[CLAUDE_API_PROVIDER_TYPE]?.value ? ['OAR_ANTHROPIC_API_BASE_URL'] : [];
}

// ─── The scratch relay's workers at the end ────────────────────────────────

/**
 * Stops every session worker the scratch relay lists (GET /api/status),
 * each through its kill route (POST /api/session-worker/<id>/kill), which
 * stops the worker's processes and checks they are gone. A relay's own
 * shutdown leaves its workers running by design (they outlive restarts),
 * and on Windows they run in consoles of their own, outside the relay's
 * process tree, so stopping the relay alone would leave them holding the
 * scratch. `{ stopped, failed, pids }`: pids are what the relay last knew,
 * for a tree kill of what is left.
 */
export async function stopWorkers(client) {
  let workers = [];
  try {
    const status = await client.call('GET', '/api/status');
    workers = status.json?.sessionWorker?.workers || [];
  } catch {
    return { stopped: [], failed: ['the worker list could not be read'], pids: [] };
  }
  const ids = [...new Set(workers.map((worker) => String(worker?.sdkSessionId || '').trim()).filter(Boolean))];
  const pids = [...new Set(workers.map((worker) => Number(worker?.pid)).filter((pid) => Number.isInteger(pid) && pid > 0))];
  const stopped = [];
  const failed = [];
  for (const id of ids) {
    try {
      const answer = await client.call('POST', `/api/session-worker/${encodeURIComponent(id)}/kill`, {});
      if (answer.status === 200 && answer.json?.ok !== false) stopped.push(id);
      else failed.push(`${id}: HTTP ${answer.status}${answer.json?.error ? ` ${answer.json.error}` : ''}`);
    } catch (error) {
      failed.push(`${id}: ${error?.message || error}`);
    }
  }
  return { stopped, failed, pids };
}

/** Saves a credential through the kind's own settings route, as the UI does. */
export async function saveCredential(client, kind, body) {
  const spec = credentialSpec(kind);
  if (!spec?.route) return { ok: false, reason: 'no settings route for this kind' };
  const answer = await client.call('POST', spec.route, { ...body, ...(spec.enable || {}) });
  if (answer.status !== 200 || answer.json?.ok === false) {
    return { ok: false, reason: `${spec.route} HTTP ${answer.status}${answer.json?.error ? `: ${answer.json.error}` : ''}` };
  }
  // The switches a new chat of the kind needs (the openai-api Features flag).
  for (const each of spec.switches || []) {
    const switched = await client.call('POST', each.route, each.body);
    if (switched.status !== 200 || switched.json?.ok === false) {
      return { ok: false, reason: `${each.route} HTTP ${switched.status}${switched.json?.error ? `: ${switched.json.error}` : ''}` };
    }
  }
  return { ok: true };
}
