import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { listenOnFetchablePort } from "./fetchable-port.mjs";
import { buildRelayServerEnv, callerLabel, createRedactingLineWriter, redactRelayLog, repoRoot, playwrightChildEnv, reserveFreePort, waitForServerReady } from "../relay-server-harness.mjs";
import { createSessionWorkerLaunchEnv } from "../../server/services/session-worker-launch-env.mjs";
import { mintAgentTokenWithKey, mintStepTokenWithKey } from "../../shared/relay-credentials.mjs";
import { sharedTestSdkDir } from "../../server/services/agent-sdk-paths.mjs";

// The e2e relay log is kept on a failure: no credential may reach it, however
// the relay's output is cut into chunks. Every value is made at run time and
// only ever asserted absent, never printed.

const token = crypto.randomUUID();
const sessionKey = `oark1_${crypto.randomBytes(24).toString("base64url")}`;
const signInCode = `oarc1_${crypto.randomBytes(32).toString("base64url")}`;
const capability = `fc1.bs_${crypto.randomBytes(6).toString("hex")}.1799999999.${crypto.randomBytes(16).toString("base64url")}`;

function written() {
  const parts = [];
  return { parts, write: (text) => parts.push(text), text: () => parts.join("") };
}

test("a secret split across two chunks is written redacted, never in pieces", () => {
  for (const secret of [token, sessionKey, signInCode, capability]) {
    for (const at of [1, 5, Math.floor(secret.length / 2), secret.length - 1]) {
      const out = written();
      const writer = createRedactingLineWriter(out.write, [token]);
      const line = `[auth] value ${secret} done\n`;
      const split = line.indexOf(secret) + at;
      writer.push(line.slice(0, split));
      assert.equal(out.text(), "", "the partial line is held");
      writer.push(line.slice(split));
      const text = out.text();
      assert.ok(!text.includes(secret), "the value is redacted");
      assert.ok(!text.includes(secret.slice(-8)), "its tail is not written either");
      assert.match(text, /^\[auth\] value \S*\[redacted\]\S* done\n$/);
    }
  }
});

test("lines are written as they complete; the held rest goes at the end, redacted", () => {
  const out = written();
  const writer = createRedactingLineWriter(out.write, [token]);
  writer.push("first line\nsecond ");
  assert.equal(out.text(), "first line\n");
  writer.push(`with Bearer ${sessionKey.slice(0, 10)}`);
  assert.equal(out.text(), "first line\n");
  writer.push(sessionKey.slice(10));
  writer.end();
  const text = out.text();
  assert.ok(!text.includes(sessionKey.slice(10)), "the key's second half is not written");
  assert.equal(text, "first line\nsecond with Bearer [redacted]");
  writer.end();
  assert.equal(out.text(), text, "a second end writes nothing");
});

test("a bare file capability and a sign-in code outside a query are redacted", () => {
  const text = redactRelayLog(`{"capability":"${capability}","code":"${signInCode}","url":"/f?k=${capability}"}`, [token]);
  assert.ok(!text.includes(capability));
  assert.ok(!text.includes(signInCode));
  assert.equal(text, '{"capability":"[redacted]","code":"[redacted]","url":"/f?k=[redacted]"}');
});

// ─── The readiness wait: windows of the timeout, extended only for a relay still starting ───

const WINDOW_MS = 400;
const running = { exitCode: null };

/** A port nothing listens on yet, and `serve(status)` to answer there from then on. */
async function laterPort(t) {
  const probe = http.createServer();
  const port = await listenOnFetchablePort(probe, "127.0.0.1");
  await new Promise((resolve) => probe.close(resolve));
  let server = null;
  t.after(() => new Promise((resolve) => (server ? server.close(resolve) : resolve())));
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    serve: (status) => new Promise((resolve, reject) => {
      server = http.createServer((req, res) => { res.statusCode = status; res.end("{}"); });
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    }),
  };
}

function waitWith(baseUrl, options) {
  const lines = [];
  const started = Date.now();
  const promise = waitForServerReady(baseUrl, "fake-token", options.proc || running, WINDOW_MS, {
    windows: 4, label: "tests/sample.test.mjs", log: (line) => lines.push(line), ...options,
  });
  return { lines, promise, elapsed: () => Date.now() - started };
}

// No upper time bound at a 400 ms window: a loaded host can run a timer late
// by that much. Where "at once" matters, the window is a minute instead.

test("readiness: a relay that exits fails at once, named", async (t) => {
  const { baseUrl } = await laterPort(t);
  const started = Date.now();
  const promise = waitForServerReady(baseUrl, "fake-token", { exitCode: 3 }, 60_000, {
    windows: 4, label: "tests/sample.test.mjs", progressAt: () => Date.now(), log: () => assert.fail("no extension"),
  });
  await assert.rejects(promise, /^Error: Server exited before readiness \(code=3\) \(tests\/sample\.test\.mjs\)$/);
  assert.ok(Date.now() - started < 30_000, `${Date.now() - started} ms`);
});

test("readiness: a relay silent for a whole window fails at its end, not extended", async (t) => {
  const { baseUrl } = await laterPort(t);
  const wait = waitWith(baseUrl, { progressAt: () => 0 });
  await assert.rejects(wait.promise, (error) => {
    assert.match(error.message, new RegExp(`^Timed out waiting for server readiness at ${baseUrl}/api/status \\(tests/sample\\.test\\.mjs\\) after \\d+\\.\\d s$`));
    return true;
  });
  assert.ok(wait.elapsed() >= WINDOW_MS, `${wait.elapsed()} ms`);
  assert.deepEqual(wait.lines, []);
});

test("readiness: a relay still printing gets another window, each extension logged", async (t) => {
  const { baseUrl, serve } = await laterPort(t);
  setTimeout(() => serve(200), 1.5 * WINDOW_MS);
  const wait = waitWith(baseUrl, { progressAt: () => Date.now() });
  await wait.promise;
  assert.ok(wait.elapsed() >= 1.5 * WINDOW_MS, `${wait.elapsed()} ms`);
  assert.ok(wait.lines.length >= 1 && wait.lines.length <= 3, wait.lines.join("\n"));
  for (const line of wait.lines) {
    assert.match(line, new RegExp(`^\\[relay-server-harness\\] ${baseUrl}/api/status \\(tests/sample\\.test\\.mjs\\) not ready after \\d+\\.\\d s, still starting \\(last output or answer \\d+\\.\\d s ago\\): waiting up to \\d+\\.\\d s$`));
  }
});

test("readiness: output that stops halfway through the second window: the third is the last", async (t) => {
  const { baseUrl } = await laterPort(t);
  const quietFrom = Date.now() + 1.5 * WINDOW_MS;
  const wait = waitWith(baseUrl, { progressAt: () => Math.min(Date.now(), quietFrom) });
  await assert.rejects(wait.promise, /extended 2× for a relay still starting$/);
  assert.ok(wait.elapsed() >= 3 * WINDOW_MS, `${wait.elapsed()} ms`);
  assert.equal(wait.lines.length, 2);
});

test("readiness: a relay starting forever fails at the fourth window", async (t) => {
  const { baseUrl } = await laterPort(t);
  const wait = waitWith(baseUrl, { progressAt: () => Date.now() });
  await assert.rejects(wait.promise, /^Error: Timed out waiting for server readiness at .+ \(tests\/sample\.test\.mjs\) after \d+\.\d s, extended 3× for a relay still starting$/);
  assert.ok(wait.elapsed() >= 4 * WINDOW_MS, `${wait.elapsed()} ms`);
  assert.equal(wait.lines.length, 3);
});

test("readiness: a 5xx answer from /api/status counts as a relay still starting", async (t) => {
  const { baseUrl, serve } = await laterPort(t);
  await serve(503);
  const wait = waitWith(baseUrl, { progressAt: () => 0 });
  await assert.rejects(wait.promise, /extended 3× for a relay still starting$/);
  assert.equal(wait.lines.length, 3);
});

test("readiness: a 401 answer is no progress: a wrong token fails after the first window", async (t) => {
  const { baseUrl, serve } = await laterPort(t);
  await serve(401);
  const wait = waitWith(baseUrl, { progressAt: () => 0 });
  await assert.rejects(wait.promise, (error) => {
    assert.match(error.message, /^Timed out waiting for server readiness at \S+ \(tests\/sample\.test\.mjs\) after \d+\.\d s$/);
    return true;
  });
  assert.deepEqual(wait.lines, []);
});

test("readiness: one window by default, as the callers with a fixed deadline expect", async (t) => {
  const { baseUrl } = await laterPort(t);
  // Output all along: only the default of one window keeps it from extending.
  await assert.rejects(
    waitForServerReady(baseUrl, "fake-token", running, WINDOW_MS, { progressAt: () => Date.now(), log: () => assert.fail("no extension") }),
    /^Error: Timed out waiting for server readiness at \S+\/api\/status after \d+\.\d s$/,
  );
});

// ─── Who waits: the test or spec file, also when another script runs it ───

/** Runs `fn` with OAR_TEST_SDK_DIR set to `value` (undefined: unset), whatever the host has, and puts the host's back. */
function withTestSdkDirEnv(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, "OAR_TEST_SDK_DIR");
  const before = process.env.OAR_TEST_SDK_DIR;
  try {
    if (value === undefined) delete process.env.OAR_TEST_SDK_DIR;
    else process.env.OAR_TEST_SDK_DIR = value;
    return fn();
  } finally {
    if (had) process.env.OAR_TEST_SDK_DIR = before;
    else delete process.env.OAR_TEST_SDK_DIR;
  }
}

test("a test relay's SDK store is the checkout's test SDK folder, unless a spec sets its own", () => {
  const paths = { stateRoot: "/home/dev/state", dataDir: "/home/dev/state/data", sdkStubDir: "/home/dev/state/sdk", cliBinDir: "/home/dev/state/bin" };
  const host = { PATH: "/usr/bin", OAR_SDK_DIR: "/home/dev/.oar/sdks" };
  assert.equal(buildRelayServerEnv({ ...paths, baseEnv: host, testSdkDir: "/home/dev/src/oar/.oar-test-sdks" }).OAR_SDK_DIR, "/home/dev/src/oar/.oar-test-sdks", "never the host's store");
  withTestSdkDirEnv(undefined, () => {
    assert.equal(buildRelayServerEnv({ ...paths, baseEnv: {} }).OAR_SDK_DIR, sharedTestSdkDir({ env: process.env }), "by default the machine-wide test folder");
  });
  for (const named of [repoRoot, path.join(repoRoot, "no-such-dir", "sdks")]) {
    withTestSdkDirEnv(named, () => {
      assert.equal(buildRelayServerEnv({ ...paths, baseEnv: {} }).OAR_SDK_DIR, path.resolve(named), "OAR_TEST_SDK_DIR names another folder");
    });
  }
  assert.equal(buildRelayServerEnv({ ...paths, baseEnv: {}, testSdkDir: null }).OAR_SDK_DIR, undefined, "none: the store under the temp HOME");
  assert.equal(buildRelayServerEnv({ ...paths, baseEnv: host, testSdkDir: "/home/dev/src/oar/.oar-test-sdks", overrides: { OAR_SDK_DIR: "/home/dev/spec-sdks" } }).OAR_SDK_DIR, "/home/dev/spec-sdks", "the spec's own wins");
});

test("the label is the test file on the call stack, also under a runner script", () => {
  assert.equal(callerLabel({ script: path.join(repoRoot, "tests", "run-e2e.mjs") }), path.join("tests", "helpers", "relay-server-harness.test.mjs"));
});

test("without a test file on the stack, the script this process runs names it, if it is one", async () => {
  // Called from a timer in a module that is no test file: nothing of this file is on the stack.
  const { later } = await import("data:text/javascript,export const later = (fn, arg) => new Promise((resolve) => setImmediate(() => resolve(fn(arg))));");
  assert.equal(await later(callerLabel, { script: path.join(repoRoot, "tests", "sample.spec.mjs") }), path.join("tests", "sample.spec.mjs"));
  assert.equal(await later(callerLabel, { script: path.join(repoRoot, "tests", "run-e2e.mjs") }), "");
});

// The keys a relay puts into its sessions' environments, read from the relay's
// own builders (not from the harness's list): the base it fills in at start,
// built in a child with an empty environment, and each provider's session
// environment over it, with a tools policy and the notify switch on.
function relaySessionEnvKeys() {
  const script = `import { buildSessionWorkerLaunchEnv } from ${JSON.stringify(pathToFileURL(path.join(repoRoot, "server", "services", "session-worker-launch-env.mjs")).href)};
process.stdout.write(JSON.stringify(Object.keys(buildSessionWorkerLaunchEnv({ repoRoot: "/home/dev/oar", serverDir: "/home/dev/oar/server", configPath: "/home/dev/oar/config.json" })).filter((key) => !(key in process.env))));`;
  const base = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { PATH: process.env.PATH || "" }, encoding: "utf8" }));
  // The bridge providers (OpenAI API, Gemini) start only with a key saved and
  // their switch on.
  const setting = (name) => (name.endsWith("_api_key") ? "k".repeat(40) : name.endsWith("_enabled") ? "true" : null);
  const key = crypto.randomBytes(32);
  const apiKey = "k".repeat(40);
  const keys = new Set(base);
  for (const provider of ["claude", "claude-api", "claude-cloud", "cursor", "grok", "deepseek", "openai", "openai-api", "gemini"]) {
    const row = { conversation_id: "conv-1", provider_type: provider, provider_model: "model-x" };
    const launch = createSessionWorkerLaunchEnv({
      stmts: { getRuntimeSessionBySdkSessionId: { get: () => row }, getRuntimeSessionByConversation: { get: () => row }, getConvAnyStatus: { get: () => undefined } },
      config: {},
      sessionWorkerLaunchEnv: { COPILOT_SDK_PATH: "/opt/example/copilot-sdk" },
      dataDir: "/home/dev/.oar-test-data",
      deepseekClaudeConfigDir: "/home/dev/.oar-test-data/deepseek-claude",
      getCursorProviderSettings: () => ({ apiKey }),
      getDeepSeekProviderSettings: () => ({ apiKey, baseUrl: "https://api.example.com" }),
      getClaudeApiProviderSettings: () => ({ apiKey }),
      readGrokApiKey: () => apiKey,
      getOpenAIProviderSettings: () => ({ apiKey, baseUrl: "https://api.example.com" }),
      agentTokenForConversation: (id) => mintAgentTokenWithKey(key, { kind: "s", subject: id }),
      readToolsPolicy: () => "step_result",
      mintStepToken: (id) => mintStepTokenWithKey(key, id),
      readAppSettingValue: setting,
      hasTelegramBot: () => true,
    });
    for (const name of Object.keys(launch.buildSessionWorkerLaunchEnvWithAgentToken("conv-1"))) keys.add(name);
  }
  return [...keys];
}

test("a suite started inside a relay session: the test relay sees none of that session's variables", () => {
  const keys = relaySessionEnvKeys();
  for (const name of ["OAR_AGENT_TOKEN", "OAR_STEP_TOKEN", "OAR_TOOLS_POLICY", "OAR_SESSION_TOOLS", "COPILOT_WEB_RELAY_SERVER_DIR", "COPILOT_WEB_RELAY_TOOLS", "COPILOT_WEB_RELAY_WORKER_KIND"]) {
    assert.ok(keys.includes(name), `${name} is among what a relay gives its sessions`);
  }
  const fake = "fake-relay-session-value";
  const host = { PATH: "/usr/bin", ...Object.fromEntries(keys.map((name) => [name, fake])) };
  const paths = { stateRoot: "/home/dev/state", dataDir: "/home/dev/state/data", sdkStubDir: "/home/dev/state/sdk", cliBinDir: "/home/dev/state/bin" };
  const env = buildRelayServerEnv({ ...paths, baseEnv: host, testSdkDir: null });
  assert.deepEqual(keys.filter((name) => env[name] === fake), [], "inherited: removed, or pinned to the test relay's own");
  assert.equal(env.PATH, "/usr/bin", "the rest of the host's environment stays");
});

test("the Playwright child run-e2e starts sees none of the relay session's variables", () => {
  const keys = relaySessionEnvKeys();
  const fake = "fake-relay-session-value";
  const host = { PATH: "/usr/bin", ...Object.fromEntries(keys.map((name) => [name, fake])) };
  const child = playwrightChildEnv({ PLAYWRIGHT_BASE_URL: "http://127.0.0.1:9" }, host);
  assert.deepEqual(keys.filter((name) => name in child), [], "removed, not blanked");
  assert.equal(child.PATH, "/usr/bin");
  assert.equal(child.PLAYWRIGHT_BASE_URL, "http://127.0.0.1:9");
  // run-e2e.mjs builds that child's environment with this function, and with
  // no environment of its own.
  const runner = fs.readFileSync(path.join(repoRoot, "tests", "run-e2e.mjs"), "utf8");
  assert.match(runner, /\benv: playwrightChildEnv\(/, "run-e2e.mjs gives the Playwright child playwrightChildEnv()");
  assert.doesNotMatch(runner, /\.\.\.process\.env\b/, "run-e2e.mjs spreads no raw process.env");
});

test("free port: an OS that hands out only low ports still gives one at or above the floor", async () => {
  const tried = [];
  const port = await reserveFreePort({ floor: 40000, allocate: async () => 1100, isFree: async (candidate) => { tried.push(candidate); return candidate >= 40002; }, random: () => 0, attempts: 5 });
  assert.equal(port, 40002);
  assert.deepEqual(tried, [40000, 40001, 40002]);
});

test("free port: the scan passes over ports fetch refuses and wraps round to the floor", async () => {
  const tried = [];
  const port = await reserveFreePort({ floor: 6665, allocate: async () => 1100, isFree: async (candidate) => { tried.push(candidate); return true; }, random: () => 0, attempts: 1 });
  assert.equal(port, 6670, "6665-6669 are fetch-bad ports");
  assert.deepEqual(tried, [6670]);
  const wrapped = await reserveFreePort({ floor: 65534, allocate: async () => 1100, isFree: async (candidate) => candidate === 65534, random: () => 0.99, attempts: 1 });
  assert.equal(wrapped, 65534);
});

test("free port: a port the OS hands out at or above the floor is taken without a scan", async () => {
  const port = await reserveFreePort({ floor: 40000, allocate: async () => 51234, isFree: async () => assert.fail("no scan") });
  assert.equal(port, 51234);
});

test("free port: nothing free at or above the floor, or no floor and only bad ports, is an error", async () => {
  await assert.rejects(reserveFreePort({ floor: 65530, allocate: async () => 1100, isFree: async () => false, attempts: 2 }), /No free test port at or above 65530/);
  await assert.rejects(reserveFreePort({ floor: 0, allocate: async () => 6000, isFree: async () => assert.fail("no scan without a floor"), attempts: 2 }), /No free test port that fetch calls/);
});

test("free port: the real allocator and scan give a port at or above a high floor", async () => {
  const port = await reserveFreePort({ floor: 60000, allocate: async () => 1100, attempts: 1 });
  assert.ok(port >= 60000 && port <= 65535, String(port));
});
