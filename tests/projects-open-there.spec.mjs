import { randomUUID } from "node:crypto";

import { devices, expect, test } from "@playwright/test";

import { apiOf, seeded } from "./project-seed-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";

/**
 * A link to a project's page (`/?project=<id>`, what a paired relay's "Open
 * there" opens), on a phone, on a relay of its own:
 *
 * - the app comes up at the project's page, the session it opened (the last
 *   one, or the one `?conv=` names) its way back; `project` leaves the address;
 * - a project the relay does not hold shows the list, with a note.
 */

test.use({ ...devices["Pixel 7"], browserName: "chromium" });

const owner = { kind: "person" };

test.describe.serial("a link to a project's page", () => {
  test.describe.configure({ timeout: 180_000 });

  let relay = null;
  let origin = "";
  let other = "";
  let hedgerowId = "";
  const suffix = Date.now();
  const api = (...args) => apiOf(relay)(...args);
  const params = (page) => new URL(page.url()).searchParams;

  async function queue(text) {
    const queued = await api("/api/message", { method: "POST", body: { text, relayMode: "agent", model: "gpt-5.4-mini" } });
    expect(queued.status, JSON.stringify(queued.payload)).toBe(200);
    return queued.payload.conversationId;
  }

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });
    origin = await queue(`hedge rota ${suffix}`);
    other = await queue(`pond survey ${suffix}`);
    relay = await seeded(relay, (service) => {
      service.createProject(owner, { key: "hedgerow", name: "Hedgerow", goal: "A hedge along the lane" });
      service.addMilestone(owner, "hedgerow", { key: "planting", title: "Planting" });
      service.updateProject(owner, "hedgerow", { state: "active" });
      service.createProject(owner, { key: "pond", name: "Pond" });
      service.updateProject(owner, "pond", { state: "active" });
    });
    const { payload } = await api("/api/projects?scope=self");
    hedgerowId = payload.relays[0].projects.find((project) => project.key === "hedgerow")?.id || "";
    expect(hedgerowId).toBeTruthy();
  });

  test.afterAll(async () => {
    await relay?.stop();
    relay = null;
  });

  const projectsButton = (page) => page.locator("#projects-btn");
  const projectPage = (page) => page.locator("#messages > .project-page");

  async function tapProjects(page) {
    if (!(await page.locator("#sidebar").evaluate((node) => node.classList.contains("open")))) {
      await page.locator("#sidebar-toggle").tap();
    }
    await expect(projectsButton(page)).toBeInViewport({ ratio: 1 });
    await projectsButton(page).tap();
  }

  async function openLink(page, query, { last = origin } = {}) {
    await page.addInitScript((id) => { localStorage.setItem("copilot_last_conv", id); }, last);
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}&${query}`);
    await page.waitForFunction(() => typeof window.toggleProjectsView === "function");
    await expect(page.locator("#startup-loading")).toHaveCount(0);
  }

  async function expectHedgerow(page) {
    await expect(projectPage(page)).toBeVisible();
    await expect(projectPage(page).locator(".project-page-name")).toHaveText("Hedgerow");
    await expect(page.locator("body")).toHaveClass(/\bprojects-view-active\b/);
    await expect(projectsButton(page)).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => params(page).has("project")).toBe(false);
  }

  test("the project's page, straight away; one tap goes back to the last session", async ({ page }) => {
    await openLink(page, `project=${encodeURIComponent(hedgerowId)}`);
    await expectHedgerow(page);
    expect(params(page).has("token")).toBe(false);
    await tapProjects(page);
    await expect(page.locator("body")).not.toHaveClass(/\bprojects-view-active\b/);
    await expect.poll(() => params(page).get("conv")).toBe(origin);
  });

  test("with ?conv= as well: the page, and that session is the way back", async ({ page }) => {
    await openLink(page, `conv=${encodeURIComponent(other)}&project=${encodeURIComponent(hedgerowId)}`);
    await expectHedgerow(page);
    await tapProjects(page);
    await expect(page.locator("body")).not.toHaveClass(/\bprojects-view-active\b/);
    await expect.poll(() => params(page).get("conv")).toBe(other);
  });

  test("a project this relay does not hold: the list, with a note", async ({ page }) => {
    await openLink(page, "project=no-such-project");
    await expect(page.locator("#messages > .projects-view")).toBeVisible();
    await expect(page.locator("#messages .project-row", { hasText: "Hedgerow" })).toBeVisible();
    await expect(projectPage(page)).toHaveCount(0);
    await expect(page.locator("#relay-toast")).toContainText("That project is not on this relay.");
    await expect.poll(() => params(page).has("project")).toBe(false);
  });
});
