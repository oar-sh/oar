import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { redactRelayLog, startRelayServer } from "./relay-server-harness.mjs";
import { bootstrapConversation, settleFakeWorkers } from "./helpers/fake-worker.mjs";
import { readRelaySecretsFile, relaySecretsPath } from "../server/services/owner-secret-store.mjs";
import { mintAgentTokenWithKey } from "../shared/relay-credentials.mjs";

// No turn a fake worker still holds outlives this file.
test.afterAll(() => settleFakeWorkers());

/**
 * A pipeline's own script, end to end over one real relay: a session's agent
 * makes a pipeline through relay_tool, writes a script for it
 * (update_pipeline with `script`), activates the pipeline whose segment names
 * that script, and runs it: the step runs the script with the relay's own
 * Node.js and the run gives back what the script wrote. The agent then
 * changes the script, and the next run gives back what the new version
 * writes.
 *
 * No CLI runs: the session is a conversation with no worker; the spec calls
 * relay_tool as its agent, with the agent token the session's worker would get.
 */

const lines = (...parts) => parts.join("\n");
const PIPELINE = lines(
  "---",
  "pipeline: word-of-the-day",
  "version: 1",
  "outputs:",
  "  - { name: word, type: text, from: emit.word }",
  "segments:",
  "  emit:",
  "    type: script",
  "    script: emit.mjs",
  "    outputs: [{ name: word, type: text }]",
  "---",
  "",
);
const emitting = (word) => lines(
  "import fs from 'node:fs';",
  `fs.writeFileSync(process.env.OAR_STEP_OUTPUTS, JSON.stringify({ word: ${JSON.stringify(word)} }));`,
  "",
);

test.describe.serial("a pipeline's own scripts through relay_tool", () => {
  // Two runs of a short script, and the relay's start.
  test.describe.configure({ timeout: 180_000 });

  let relay = null;
  let conversationId = "";
  let agentToken = "";

  async function api(route, { method = "GET", body, token = relay.token } = {}) {
    const response = await fetch(`${relay.baseUrl}${route}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, payload: await response.json().catch(() => null) };
  }

  // relay_tool as the session's own agent; a failed answer carries the relay's log tail (redacted).
  async function tool(action, args) {
    const answer = await api("/api/remote-relays/tool", { method: "POST", token: agentToken, body: { conversationId, action, args } });
    const tail = () => redactRelayLog(relay?.relayLog?.() || "(no output kept)", [relay?.token, agentToken].filter(Boolean));
    expect(answer.status, `${action}: ${JSON.stringify(answer.payload)}\n--- relay\n${answer.status === 200 ? "" : tail()}`).toBe(200);
    return answer.payload;
  }

  async function runOnce() {
    const ran = await tool("run_pipeline", { pipeline: "word-of-the-day", wait_seconds: 60 });
    expect(ran.status, JSON.stringify(ran)).toBe("ok");
    return ran;
  }

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });
    expect((await api("/api/settings/agent-sessions", { method: "POST", body: { enabled: true } })).status).toBe(200);
    // The agent may make pipelines without a card; the one it makes it then edits and runs for its session.
    const rights = await api("/api/settings/agent-sessions", { method: "POST", body: { rights: { levels: { pipelines: "always" } } } });
    expect(rights.status, JSON.stringify(rights.payload)).toBe(200);
    conversationId = await bootstrapConversation({ title: "script author" }, { baseUrl: () => relay.baseUrl, token: () => relay.token });
    const { secrets } = readRelaySecretsFile(relaySecretsPath(relay.dataDir));
    expect(Boolean(secrets?.agentKey), "the test relay has an agent key").toBe(true);
    agentToken = mintAgentTokenWithKey(secrets.agentKey, { kind: "session", subject: conversationId });
  });

  test.afterAll(async () => {
    if (relay) await relay.stop();
    relay = null;
  });

  test("create a script, name it in a segment, run; change it, and the next run uses the new version", async () => {
    // The pipeline first, as a draft: its segment names a script it does not have yet.
    const made = await tool("update_pipeline", { create: true, text: PIPELINE });
    expect(made.created).toBe(true);
    const pipelineId = made.pipeline.id;

    const created = await tool("update_pipeline", { pipeline: pipelineId, script: "emit.mjs", create: true, text: emitting("first") });
    expect(created.script).toMatchObject({ name: "emit.mjs", version: 1 });

    const head = await tool("read_pipeline", { pipeline: pipelineId });
    const active = await tool("update_pipeline", { pipeline: pipelineId, version: head.pipeline.version, state: "active" });
    expect(active.pipeline.state).toBe("active");

    const first = await runOnce();
    expect(first.outputs).toEqual({ word: "first" });

    // The change, at the version the agent read.
    const read = await tool("read_pipeline", { pipeline: pipelineId, script: "emit.mjs" });
    expect(read.script).toMatchObject({ name: "emit.mjs", version: 1, usedBy: ["emit"] });
    expect(read.script.code).toBe(emitting("first"));
    const changed = await tool("update_pipeline", { pipeline: pipelineId, script: "emit.mjs", version: read.script.version, text: emitting("second") });
    expect(changed.script).toMatchObject({ name: "emit.mjs", version: 2 });

    const second = await runOnce();
    expect(second.outputs).toEqual({ word: "second" });
    expect(second.run.id).not.toBe(first.run.id);

    // The first run still names what it ran: its outputs stay those of version 1.
    const earlier = await tool("read_run", { run: first.run.id });
    expect(earlier.run.state).toBe("succeeded");
    expect(earlier.steps.find((row) => row.segment === "emit")?.outputs).toEqual({ word: "first" });
  });
});
