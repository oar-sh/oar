import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { startConversation, settleFakeWorkers } from "./helpers/fake-worker.mjs";
import { seeded } from "./project-seed-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";

/**
 * A waiting question and the views read with no session open, on a relay of
 * its own, at 1280 px. With nothing open, the latest question's session opens
 * by itself (the questions poll, every 3 s). Not over the Projects page nor
 * over Pipelines: they are being read. Left, the session opens as before.
 *
 * The relay's answer to the questions poll is set by the test, so the
 * question comes in while the view is open.
 */

const DESKTOP = { width: 1280, height: 860 };
const owner = { kind: "person" };

test.describe.serial("a waiting question does not open over Projects or Pipelines", () => {
  test.describe.configure({ timeout: 180_000 });

  let relay = null;
  let session = "";
  const suffix = Date.now();
  const convParam = (page) => new URL(page.url()).searchParams.get("conv");

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });
    const started = await startConversation({ text: `orchard question ${suffix}` }, { baseUrl: () => relay.baseUrl, token: () => relay.token });
    await started.worker.take(started.messageId);
    const answered = await started.worker.respond(started.messageId, { text: `orchard answer ${suffix}`, model: "gpt-5.4-mini", mode: "agent" });
    expect(answered.ok).toBeTruthy();
    session = started.conversationId;
    relay = await seeded(relay, (service) => {
      service.createProject(owner, { key: "orchard", name: "Orchard", goal: "Apple trees along the lane" });
      service.addMilestone(owner, "orchard", { key: "planting", title: "Planting" });
      service.addSlice(owner, "orchard", { milestone: "planting", key: "rootstock", title: "Rootstock" });
      service.updateProject(owner, "orchard", { state: "active" });
    });
  });

  test.afterAll(async () => {
    await settleFakeWorkers();
    await relay?.stop();
    relay = null;
  });

  test("the question comes in on the project page and on Pipelines: the view stays; left, its session opens", async ({ page }, testInfo) => {
    let waiting = false;
    let polls = 0;
    let quietPolls = 0;
    await page.route((url) => url.pathname === "/api/relay-questions", (route) => {
      if (waiting) polls += 1;
      else quietPolls += 1;
      const questions = waiting
        ? [{ id: "q-orchard", conversationId: session, status: "pending", question: "Plant the next row?", createdAt: new Date().toISOString() }]
        : [];
      return route.fulfill({ json: { questions } });
    });
    const twoPolls = async () => {
      polls = 0;
      waiting = true;
      await expect.poll(() => polls, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
    };
    // The question settled elsewhere: a poll answers with none before the view is left.
    const settled = async () => {
      quietPolls = 0;
      waiting = false;
      await expect.poll(() => quietPolls, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
    };

    await page.setViewportSize(DESKTOP);
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForFunction(() => typeof window.toggleProjectsView === "function" && typeof window.togglePipelinesView === "function");
    await expect(page.locator("#startup-loading")).toHaveCount(0);
    expect(convParam(page)).toBeNull();

    // The project page, opened over nothing.
    await page.evaluate(() => window.toggleProjectsView());
    await page.locator("#messages .project-row", { hasText: "Orchard" }).locator(".project-state").click();
    const projectPage = page.locator("#messages > .project-page");
    await expect(projectPage.locator(".project-page-name")).toHaveText("Orchard");
    await twoPolls();
    await expect(page.locator("body")).toHaveClass(/\bprojects-view-active\b/);
    await expect(projectPage).toBeVisible();
    expect(convParam(page)).toBeNull();
    await page.screenshot({ path: testInfo.outputPath("project-page-question-waiting-1280.png") });

    // Pipelines, opened over nothing.
    await settled();
    await page.evaluate(() => window.toggleProjectsView());
    await expect(page.locator("body")).not.toHaveClass(/\bprojects-view-active\b/);
    await page.evaluate(() => window.togglePipelinesView());
    await expect(page.locator("body")).toHaveClass(/\bpipelines-view-active\b/);
    await twoPolls();
    await expect(page.locator("body")).toHaveClass(/\bpipelines-view-active\b/);
    expect(convParam(page)).toBeNull();
    await page.screenshot({ path: testInfo.outputPath("pipelines-question-waiting-1280.png") });

    // Left with nothing open: the question's session opens, as before.
    await page.evaluate(() => window.togglePipelinesView());
    await expect(page.locator("body")).not.toHaveClass(/\bpipelines-view-active\b/);
    await expect.poll(() => convParam(page), { timeout: 20_000 }).toBe(session);
  });
});
