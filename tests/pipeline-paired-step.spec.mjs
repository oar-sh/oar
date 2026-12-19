import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { redactRelayLog, sleep, startRelayServer } from "./relay-server-harness.mjs";
import { bootstrapConversation, createFakeWorker, respondAsWorker, settleFakeWorkers } from "./helpers/fake-worker.mjs";
import { readRelaySecretsFile, relaySecretsPath } from "../server/services/owner-secret-store.mjs";
import { mintAgentTokenWithKey } from "../shared/relay-credentials.mjs";

// No turn a fake worker still holds outlives this file.
test.afterAll(() => settleFakeWorkers());

/**
 * A pipeline step that runs on a paired relay, end to end over two real
 * relays (EXE-PAIRED): relay A ("home-test") holds the pipeline and its run,
 * relay B ("peer-test") is paired with it (permission full) and runs the
 * step's session. A's Run starts the run; A's executor makes the session on
 * B and queues the step's prompt there. The spec plays B's worker: it takes
 * the prompt, and as that session's agent it sends step_result through B's
 * relay_tool with no relay named, so B sends it home to A. A's run view
 * (read_run) then shows the step and the run succeeded with the outputs B's
 * session handed in, and A archives the session on B.
 *
 * No CLI runs: a "turn" is a message the spec took off B's queue as the
 * session's worker (helpers/fake-worker.mjs).
 */

const PEER = "peer-test";
const HOME = "home-test";
const SUMMARY = "The paired relay ran this step.";
const lines = (...parts) => parts.join("\n");
const PIPELINE = lines(
  "---",
  "pipeline: paired-step",
  "version: 1",
  `executor: { relay: ${PEER}, provider: github, model: gpt-5.4-mini }`,
  "segments:",
  "  draft:",
  "    type: agent",
  "    outputs: [{ name: summary, type: text }]",
  "---",
  "",
  "## draft",
  "",
  "Write a one-line summary of where this step runs.",
  "",
);

function createApi(getRelay) {
  async function api(route, { method = "GET", body, headers = {} } = {}) {
    const relay = getRelay();
    const response = await fetch(`${relay.baseUrl}${route}`, {
      method,
      headers: { Authorization: `Bearer ${relay.token}`, "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const payload = await response.json().catch(() => null);
    return { status: response.status, payload, retryAfter: response.headers.get("retry-after") };
  }
  // The same relay, for the worker the spec plays (helpers/fake-worker.mjs).
  api.relay = { baseUrl: () => getRelay().baseUrl, token: () => getRelay().token };
  return api;
}

// A 429 is not a failure: wait as long as the answer says (5 s if it says nothing), then go on.
async function waitOutRateLimit(answer) {
  if (answer.status !== 429) return false;
  const seconds = Number(answer.payload?.retryAfterSeconds) || Number(answer.retryAfter) || 5;
  await sleep(seconds * 1000);
  return true;
}

// Polls every 1.5 s: read_run is at most 60 calls a minute per conversation.
// `ended` names a state the wait can no longer get past (the run ended without it): it fails at once.
// On a timeout or an end, `diagnose` adds what the spec saw to the error.
async function waitFor(check, { timeout = 90_000, interval = 1_500, what = "the condition", ended = null, diagnose = null } = {}) {
  const fail = async (headline) => {
    const detail = diagnose ? await diagnose().catch((error) => `(no diagnosis: ${error?.message || error})`) : "";
    throw new Error(`${headline}${detail ? `\n${detail}` : ""}`);
  };
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    const end = ended?.();
    if (end) return fail(`${end} before ${what}`);
    await sleep(interval);
  }
  return fail(`Timed out waiting for ${what}`);
}

test.describe.serial("a pipeline step on a paired relay", () => {
  // Two 90 s waits on the run view, the archive wait and the start of two relays.
  test.describe.configure({ timeout: 360_000 });

  let relayA = null;
  let relayB = null;
  const apiA = createApi(() => relayA);
  const apiB = createApi(() => relayB);
  let pipelineId = "";
  let reader = "";
  // The last answer of read_run, and the agent tokens minted (kept out of any print).
  let lastView = null;
  const minted = [];

  // A session's own agent token on B, as its worker gets it. Never printed.
  function agentTokenOnB(conversationId) {
    const { secrets } = readRelaySecretsFile(relaySecretsPath(relayB.dataDir));
    expect(Boolean(secrets?.agentKey), "the test relay has an agent key").toBe(true);
    const token = mintAgentTokenWithKey(secrets.agentKey, { kind: "session", subject: conversationId });
    minted.push(token);
    return token;
  }

  // A's run view: read_run through A's relay_tool, for a conversation of A.
  // Null after a 429 (waited out): the caller polls again.
  async function runView(runId) {
    const read = await apiA("/api/remote-relays/tool", { method: "POST", body: { conversationId: reader, action: "read_run", args: { run: runId } } });
    if (await waitOutRateLimit(read)) return null;
    expect(read.status, JSON.stringify(read.payload)).toBe(200);
    lastView = read.payload;
    return read.payload;
  }

  // The run ended without what the wait needs: skipped, failed or cancelled.
  function runEnded() {
    const state = lastView?.run?.state;
    return ["skipped", "failed", "cancelled"].includes(state) ? `The run ended ${state}` : null;
  }

  // What a timed-out wait saw: A's last run view, B's sessions, both relays' log tails (redacted).
  async function diagnose() {
    const step = lastView?.steps?.find((row) => row.segment === "draft") || null;
    const sessionsOnB = [];
    for (const route of ["/api/conversations", "/api/conversations?archived=true"]) {
      const { status, payload } = await apiB(route);
      for (const row of payload?.conversations || []) sessionsOnB.push({ id: row.id, title: row.title, archived: row.archived === true, state: row.state });
      if (status !== 200) sessionsOnB.push({ route, status });
    }
    const tail = (relay) => redactRelayLog(relay?.relayLog?.() || "(no output kept)", [relayA?.token, relayB?.token, ...minted].filter(Boolean));
    return [
      `--- last read_run: run ${JSON.stringify(lastView?.run ? { id: lastView.run.id, state: lastView.run.state, error: lastView.run.error } : null)}`,
      `--- last read_run: step draft ${JSON.stringify(step)}`,
      `--- sessions on B ${JSON.stringify(sessionsOnB)}`,
      `--- relay A (home)\n${tail(relayA)}`,
      `--- relay B (peer)\n${tail(relayB)}`,
    ].join("\n");
  }

  test.beforeAll(async () => {
    relayA = await startRelayServer({ token: randomUUID() });
    relayB = await startRelayServer({ token: randomUUID() });
    expect((await apiA("/api/settings/pwa-app-name", { method: "POST", body: { appName: HOME } })).status).toBe(200);
    expect((await apiB("/api/settings/pwa-app-name", { method: "POST", body: { appName: PEER } })).status).toBe(200);
    // Both ways: B sends the step_result back to A over its own pairing.
    expect((await apiA("/api/settings/remote-relays", { method: "POST", body: { publicUrl: relayA.baseUrl } })).status).toBe(200);
    const added = await apiA("/api/remote-relays", { method: "POST", body: { url: relayB.baseUrl, token: relayB.token } });
    expect(added.payload?.ok, JSON.stringify(added.payload)).toBe(true);
    expect(added.payload?.pairedBack, JSON.stringify(added.payload)).toBe(true);
    // C1: a pipeline executor on a paired relay needs permission full there.
    const full = await apiA(`/api/remote-relays/${encodeURIComponent(added.payload.relay.id)}`, { method: "PATCH", body: { permission: "full" } });
    expect(full.status, JSON.stringify(full.payload)).toBe(200);

    const made = await apiA("/api/pipelines", { method: "POST", body: { text: PIPELINE, state: "active" } });
    expect(made.status, JSON.stringify(made.payload)).toBe(200);
    pipelineId = made.payload.pipelineId;
    expect(made.payload.state).toBe("active");
    reader = await bootstrapConversation({ title: "pipeline reader" }, apiA.relay);
  });

  test.afterAll(async () => {
    if (relayA) await relayA.stop();
    if (relayB) await relayB.stop();
    relayA = null;
    relayB = null;
  });

  test("Run on the home: the step runs on the paired relay, its session's step_result goes home, the run succeeds there", async () => {
    const started = await apiA(`/api/pipelines/${encodeURIComponent(pipelineId)}/runs`, { method: "POST", body: { inputs: {} } });
    expect(started.status, JSON.stringify(started.payload)).toBe(200);
    const runId = String(started.payload?.run?.id || "");
    expect(runId).not.toBe("");

    // The step runs on B: A's run view names B's relay and the session there.
    const peerId = (await apiB("/api/relay/identity")).payload?.relayId;
    expect(peerId).toBeTruthy();
    const running = await waitFor(async () => {
      const step = (await runView(runId))?.steps?.find((row) => row.segment === "draft");
      return step?.state === "running" && step.conversationId ? step : null;
    }, { what: "the step to run on the paired relay", ended: runEnded, diagnose });
    expect(running.relay).toBe(peerId);
    const far = running.conversationId;
    const onHome = await apiA(`/api/conversation/${encodeURIComponent(far)}`);
    expect(onHome.status, "the session is not on the home").toBe(404);

    // B's worker takes the step's prompt: the segment's text, the output port, and where step_result goes.
    const worker = createFakeWorker({ ...apiB.relay, sessionId: far, conversationId: far });
    const prompt = await worker.take();
    expect(prompt.text).toContain("Write a one-line summary of where this step runs.");
    expect(prompt.text).toContain("summary (text");
    expect(prompt.text).toContain(`step_result", relay: "${HOME}", run: "${runId}", step: "${running.id}"`);

    // Its agent reports with no relay named: B sends it home, and A takes it.
    const reported = await apiB("/api/remote-relays/tool", {
      method: "POST",
      headers: { Authorization: `Bearer ${agentTokenOnB(far)}` },
      body: { conversationId: far, action: "step_result", args: { run: runId, step: running.id, status: "ok", outputs: { summary: SUMMARY } } },
    });
    expect(reported.status, JSON.stringify(reported.payload)).toBe(200);
    expect(reported.payload.relay).toBe(HOME);
    expect(reported.payload.state).toBe("succeeded");
    // The turn ends; A may have archived the session already, which ends the turn too.
    await respondAsWorker(prompt.id, { conversationId: far, text: "Reported the summary.", model: "gpt-5.4-mini", mode: "agent" }).catch(() => null);

    // A's run view: the step succeeded on B with B's outputs, and the run with it.
    const view = await waitFor(async () => {
      const read = await runView(runId);
      return read?.run?.state === "succeeded" ? read : null;
    }, { what: "the run to succeed on the home", ended: runEnded, diagnose });
    const step = view.steps.find((row) => row.segment === "draft");
    expect({ state: step.state, relay: step.relay, conversationId: step.conversationId, outputs: step.outputs })
      .toEqual({ state: "succeeded", relay: peerId, conversationId: far, outputs: { summary: SUMMARY } });
    expect(view.run.pipelineId).toBe(pipelineId);

    // The session on B is archived through the pairing once the step is done.
    await waitFor(async () => {
      const listed = await apiB("/api/conversations?archived=true");
      if (await waitOutRateLimit(listed)) return null;
      return (listed.payload?.conversations || []).find((row) => row.id === far)?.archived === true;
    }, { what: "the session on the paired relay to be archived", timeout: 60_000, diagnose });
  });
});
