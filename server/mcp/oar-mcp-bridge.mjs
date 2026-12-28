#!/usr/bin/env node
'use strict';

// The stdio shim in front of the OAR MCP gateway (plan §9, MS11): a host
// that starts its MCP servers as local processes (agy, Grok) gets one of
// these per registry server the session has on. It reads newline-delimited
// JSON-RPC on stdin, posts each message to the gateway's path for that
// server (http://127.0.0.1:<port>/s/<name>) and writes the answer on
// stdout. It holds no server's credential: the gateway adds that.
//
// Its own credential is a bridge token (oarg2_) bound to this session and
// this one server. It never reads the relay's agent key and never makes a
// token: its launch names a handoff file (--handoff, a path, no secret) that
// its worker wrote just before it started the CLI, with a one-time code the
// gateway handed out (mcp-gateway/bridge-handoff.mjs). The shim reads and
// deletes that file and swaps the code at the gateway (POST /bridge/claim)
// for its token, which it renews there (POST /bridge/renew) at 80 % of its
// life. The token never crosses the host's MCP config (ACP's session/new
// carries the launch, env included, to the host), is never written anywhere
// and lives only in this process. A claim or renew the gateway refuses (the
// session archived, the server switched off, a relay restart) ends the
// renewing: every request is then answered with an error that says why, and
// the process keeps running until its CLI is started again.
//
// Only a loopback gateway URL is taken: the token never leaves the machine.
// A gateway that does not answer becomes a JSON-RPC error for that request;
// the shim keeps running, so the host does not mark the server failed.

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import { resolveDataDir } from '../services/data-dir-resolution.mjs';
import { bridgeHandoffPath, takeBridgeHandoff, writeBridgeHandoff } from '../services/mcp-gateway/bridge-handoff.mjs';

const MODULE_PATH = fileURLToPath(import.meta.url);
const SERVER_DIR = path.resolve(path.dirname(MODULE_PATH), '..');

// The variables a launch carries so the shim finds the relay's data folder
// (none is a secret; hosts may start MCP servers with a trimmed env).
export const MCP_BRIDGE_ENV_KEYS = Object.freeze(['COPILOT_WEB_RELAY_DATA_DIR', 'COPILOT_WEB_RELAY_CONFIG', 'COPILOT_WEB_RELAY_ROOT', 'COPILOT_WEB_RELAY_SERVER_DIR']);
const NAME_PATTERN = /^[a-z][a-z0-9_-]{1,23}$/;
const LOOPBACK_URL = /^http:\/\/(?:127\.0\.0\.1|localhost):(\d{2,5})\/?$/;
const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const CREDENTIAL_TIMEOUT_MS = 30_000;
// A renew that could not reach the gateway is tried again this much later.
const RENEW_RETRY_MS = 60_000;

const toText = (value) => String(value ?? '').trim();

/** `--name value` or `--name=value` from argv ('' when absent). */
export function argOf(argv, name) {
  const args = Array.isArray(argv) ? argv.map((arg) => String(arg ?? '')) : [];
  const index = args.indexOf(`--${name}`);
  if (index !== -1) return toText(args[index + 1]);
  const inline = args.find((arg) => arg.startsWith(`--${name}=`));
  return inline ? toText(inline.slice(name.length + 3)) : '';
}

/** The gateway endpoint for `server` from a loopback base URL, or '' when either is not acceptable. */
export function bridgeEndpoint(url, server) {
  const match = LOOPBACK_URL.exec(toText(url));
  if (!match || !NAME_PATTERN.test(toText(server))) return '';
  const port = Number(match[1]);
  if (!(port > 0 && port < 65536)) return '';
  return `${toText(url).replace(/\/+$/, '')}/s/${server}`;
}

/** The relay's data folder as a worker or the shim finds it ('' when none). */
function dataDirOf(env, serverDir = SERVER_DIR) {
  try {
    return resolveDataDir({ env, configPath: toText(env?.COPILOT_WEB_RELAY_CONFIG), serverDir });
  } catch {
    return '';
  }
}

async function postJson(fetchImpl, url, { body, token } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CREDENTIAL_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body ?? {}),
      signal: controller.signal,
    });
    let parsed = null;
    try { parsed = JSON.parse(await response.text()); } catch {}
    return { status: response.status, body: parsed };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The shim's credential: `token()` resolves { token } or { error } for the
 * next request. The first call claims the code in `handoffPath` (the file is
 * deleted, whatever comes of it); from then on the token is renewed at the
 * gateway at 80 % of its life, by a timer and before a request that finds it
 * due. A refused claim or renew is final: `error` says why. A renew that
 * could not reach the gateway keeps the current token and is tried again.
 * `token` (tests only, never from the environment) is used as it is.
 */
export function createBridgeCredential({ handoffPath = '', server = '', baseUrl = '', fetchImpl = globalThis.fetch, now = Date.now, fsImpl, setTimer = setTimeout, clearTimer = clearTimeout, log = () => {}, token: given = '' } = {}) {
  const fixed = toText(given);
  const base = toText(baseUrl).replace(/\/+$/, '');
  let token = '';
  let expiresAt = 0;
  let renewAt = 0;
  let refusal = '';
  let claimed = false;
  let busy = null;
  let timer = null;

  const refuse = (why) => {
    refusal = why;
    token = '';
    if (timer) clearTimer(timer);
    timer = null;
    log(`no more gateway credential: ${why}`);
  };
  const reason = (answer, fallback) => (typeof answer?.body?.message === 'string' && answer.body.message ? answer.body.message.slice(0, 300) : `${fallback} (${answer?.status})`);

  function take(answer) {
    const value = toText(answer?.body?.token);
    const until = Number(answer?.body?.expiresAt);
    if (answer?.status !== 200 || !value || !(until > now())) return false;
    token = value;
    expiresAt = until;
    renewAt = now() + Math.floor((until - now()) * 0.8);
    schedule(renewAt - now());
    return true;
  }

  function schedule(delayMs) {
    if (timer) clearTimer(timer);
    timer = setTimer(() => { timer = null; ensure().catch(() => {}); }, Math.max(1000, delayMs));
    timer?.unref?.();
  }

  async function claim() {
    claimed = true;
    const code = takeBridgeHandoff(handoffPath, fsImpl ? { fsImpl } : {});
    if (!code) return refuse('no one-time code was handed to this MCP bridge; the session\'s next start of its CLI brings one');
    let answer;
    try {
      answer = await postJson(fetchImpl, `${base}/bridge/claim`, { body: { code, server } });
    } catch {
      return refuse('the OAR gateway was not reachable to take the one-time code (is the relay running?)');
    }
    if (!take(answer)) refuse(reason(answer, 'the OAR gateway refused the one-time code'));
  }

  async function renew() {
    let answer;
    try {
      answer = await postJson(fetchImpl, `${base}/bridge/renew`, { token });
    } catch {
      if (!(expiresAt > now())) return refuse('the bridge token expired while the OAR gateway was not reachable');
      renewAt = now() + RENEW_RETRY_MS;
      return schedule(RENEW_RETRY_MS);
    }
    if (!take(answer)) refuse(reason(answer, 'the OAR gateway refused to renew the bridge token'));
  }

  // One claim or renew at a time. `busy` is cleared once the run settles,
  // never inside it: a run with nothing to await ends before it is assigned.
  function ensure() {
    if (!busy) {
      busy = (async () => {
        if (refusal) return;
        if (!claimed) await claim();
        else if (token && now() >= renewAt) await renew();
      })().finally(() => { busy = null; });
    }
    return busy;
  }

  return {
    async token() {
      if (fixed) return { token: fixed };
      await ensure();
      if (refusal) return { error: refusal };
      return token ? { token } : { error: 'no gateway credential' };
    },
    stop() {
      if (timer) clearTimer(timer);
      timer = null;
    },
  };
}

/**
 * A host's launch of the shim for one server of one conversation: the
 * command, its args (no secret: the handoff file's path) and an env of the
 * data-folder variables only. null without a handoff path.
 */
export function buildMcpBridgeLaunch({ nodePath = process.execPath, server, url, handoffPath, env = process.env, scriptPath = MODULE_PATH } = {}) {
  const handoff = toText(handoffPath);
  if (!handoff || !path.isAbsolute(handoff) || !bridgeEndpoint(url, server)) return null;
  const launchEnv = {};
  for (const key of MCP_BRIDGE_ENV_KEYS) {
    const value = toText(env?.[key]);
    if (value) launchEnv[key] = value;
  }
  return {
    command: toText(nodePath),
    args: [scriptPath, '--server', toText(server), '--url', toText(url).replace(/\/+$/, ''), '--handoff', handoff],
    env: launchEnv,
  };
}

// The gateway servers a selection has on ([{ name, handoff }]).
function bridgeServersOn(tools, gateway) {
  if (!gateway || typeof gateway.url !== 'string' || !tools || typeof tools !== 'object') return [];
  return (Array.isArray(gateway.servers) ? gateway.servers : [])
    .filter((server) => server && typeof server.name === 'string' && server.name !== 'oar' && tools[`mcp.${server.name}`] === true);
}

/**
 * The shim launches of a session's gateway servers that its selection has on
 * ([{ name, launch }]): `gateway` is the delivered { url, servers } (null:
 * none). OAR's own server name is never taken (the registry reserves it). The
 * same delivery gives the same launches (a code is not in them), so a running
 * CLI is not restarted for a new code. None without the relay's data folder.
 */
export function gatewayBridgeLaunches({ tools, gateway, conversationId, env = process.env, nodePath = process.execPath, dataDir = dataDirOf(env) } = {}) {
  return bridgeServersOn(tools, gateway)
    .map((server) => ({ name: server.name, launch: buildMcpBridgeLaunch({ nodePath, server: server.name, url: gateway.url, handoffPath: bridgeHandoffPath(dataDir, conversationId, server.name), env }) }))
    .filter((entry) => entry.launch);
}

/**
 * Writes the one-time codes of the delivered servers the selection has on to
 * their handoff files, for a CLI about to start (and its shims with it).
 * Returns how many were written; one that cannot be written is logged and
 * left out (that shim then answers that it got no code).
 */
export function writeGatewayBridgeHandoffs({ tools, gateway, conversationId, env = process.env, dataDir = dataDirOf(env), log = () => {}, ...options } = {}) {
  let written = 0;
  for (const server of bridgeServersOn(tools, gateway)) {
    if (typeof server.handoff !== 'string' || !server.handoff) continue;
    try {
      writeBridgeHandoff({ dataDir, conversationId, server: server.name, code: server.handoff, env, ...options });
      written += 1;
    } catch (error) {
      log(`mcp bridge handoff for ${server.name} not written: ${error?.message || error}`);
    }
  }
  return written;
}

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

/**
 * The forwarder: `handleLine(line)` posts one JSON-RPC message and resolves
 * what to write back (an object, or null for a notification or nothing).
 * `token` is the token, or a function that gives it for each message:
 * a text, or { token } / { error } (createBridgeCredential's token()).
 */
export function createMcpBridge({ endpoint, token: tokenOf, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, server = '' } = {}) {
  async function forward(message) {
    const isRequest = message && typeof message === 'object' && Object.hasOwn(message, 'id') && message.id !== null && typeof message.method === 'string';
    let got = tokenOf;
    try {
      got = typeof tokenOf === 'function' ? await tokenOf() : tokenOf;
    } catch {
      got = { error: 'no gateway credential' };
    }
    const token = typeof got === 'string' ? toText(got) : toText(got?.token);
    if (!token) {
      const why = typeof got === 'object' && got?.error ? got.error : 'no gateway credential';
      return isRequest ? rpcError(message.id, -32001, `MCP server ${server}: ${why}`) : null;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(message),
        signal: controller.signal,
      });
      const text = await response.text();
      if (!isRequest) return null;
      if (!text.trim()) return rpcError(message.id, -32002, `MCP server ${server}: the gateway answered ${response.status} without a body`);
      try {
        return JSON.parse(text);
      } catch {
        return rpcError(message.id, -32002, `MCP server ${server}: the gateway's answer was not JSON (${response.status})`);
      }
    } catch (error) {
      if (!isRequest) return null;
      const why = error?.name === 'AbortError' ? 'timed out' : 'is not reachable (is the relay running?)';
      return rpcError(message.id, -32003, `MCP server ${server}: the OAR gateway ${why}`);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async handleLine(line) {
      const text = String(line ?? '').trim();
      if (!text) return null;
      let message;
      try {
        message = JSON.parse(text);
      } catch {
        return rpcError(null, -32700, 'parse error');
      }
      // A batch is sent message by message; the answers come back as one array.
      if (Array.isArray(message)) {
        const answers = (await Promise.all(message.map(forward))).filter(Boolean);
        return answers.length ? answers : null;
      }
      return forward(message);
    },
  };
}

/** The process: argv `--server <name> --url <loopback base> --handoff <file>`. `token` is a test seam only. */
export function runMcpBridge({ argv = process.argv.slice(2), stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, exit = (code) => process.exit(code), fetchImpl = globalThis.fetch, token: given = '' } = {}) {
  const log = (text) => { try { stderr.write(`[oar-mcp-bridge] ${text}\n`); } catch {} };
  const server = argOf(argv, 'server');
  const url = argOf(argv, 'url');
  const endpoint = bridgeEndpoint(url, server);
  const handoffPath = argOf(argv, 'handoff');
  if (!endpoint || (!handoffPath && !given)) {
    log('usage: --server <name> --url http://127.0.0.1:<port> --handoff <file>');
    exit(2);
    return null;
  }
  const credential = createBridgeCredential({ handoffPath, server, baseUrl: url, fetchImpl, log, token: given });
  const bridge = createMcpBridge({ endpoint, token: () => credential.token(), fetchImpl, server });
  // The code is claimed at once: it is good for a minute only.
  credential.token().catch(() => {});
  const write = (value) => {
    if (!value) return;
    try { stdout.write(`${JSON.stringify(value)}\n`); } catch (error) { log(`stdout write failed: ${error?.message || error}`); }
  };
  const rl = readline.createInterface({ input: stdin, crlfDelay: Infinity });
  rl.on('line', (line) => { bridge.handleLine(line).then(write, (error) => log(`forward failed: ${error?.message || error}`)); });
  rl.on('close', () => { credential.stop(); exit(0); });
  return { bridge, credential, close: () => rl.close() };
}

if (process.argv[1] && path.resolve(process.argv[1]) === MODULE_PATH) runMcpBridge();
