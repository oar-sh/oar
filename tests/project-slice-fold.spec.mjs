import { randomUUID } from "node:crypto";

import { devices, expect, test } from "@playwright/test";

import { apiOf, seeded } from "./project-seed-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";
import { tEn } from "./i18n-en.mjs";

/**
 * A slice on a project's page folds to its head and owner line, on a relay
 * of its own, at 1920 and on a Pixel 7, dark and light:
 *
 * - every slice starts folded: state, key, title, "waits on you" and the
 *   owner line and its "…" show, the commit check and note do not;
 * - a slice that waits on the owner has a mark in its head while folded;
 * - a click on the head unfolds it, a reload keeps it, a click folds it
 *   again and a reload keeps that too;
 * - the owner line's session button opens the session and leaves the fold
 *   as it is;
 * - Enter and Space on the head fold and unfold it, with a focus ring;
 * - a slice with nothing to fold has no fold;
 * - nothing is wider than the screen.
 *
 * The project and its sessions are made in the relay's database while it is
 * stopped (project-seed-helpers.mjs).
 */

const owner = { kind: "person" };
const VIEWS = [["1920", { viewport: { width: 1920, height: 1080 } }], ["Pixel 7", devices["Pixel 7"]]];

test.describe.serial("a slice folds on a project's page", () => {
  test.describe.configure({ timeout: 240_000 });

  let relay = null;
  let picker = "";
  const suffix = Date.now();
  const api = (...args) => apiOf(relay)(...args);

  async function conversation(text) {
    const queued = await api("/api/message", { method: "POST", body: { text, relayMode: "agent", model: "gpt-5.4-mini" } });
    expect(queued.status, JSON.stringify(queued.payload)).toBe(200);
    return queued.payload.conversationId;
  }

  async function openPage(page) {
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForFunction(() => typeof window.toggleProjectsView === "function");
    await expect(page.locator("#startup-loading")).toHaveCount(0);
    const view = page.locator(".projects-view");
    const projectPage = page.locator(".project-page");
    // The app may still open the last conversation after the start, which
    // leaves the view: open it again until Orchard's page stays. Projects
    // opens at the list the first time, and at Orchard's page after a reload
    // (the project open last).
    await expect(async () => {
      if (await view.isVisible()) await view.locator(".project-row", { hasText: "Orchard" }).locator(".project-name").click({ timeout: 2_000 });
      else if (!(await projectPage.isVisible())) await page.evaluate(() => window.toggleProjectsView());
      await expect(projectPage.locator(".project-page-name")).toHaveText("Orchard", { timeout: 2_000 });
      await expect(projectPage.locator('[data-block="milestones"] .project-slice').first()).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    return projectPage;
  }

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });
    picker = await conversation(`orchard picker ${suffix}`);
    const checker = await conversation(`orchard checker ${suffix}`);
    relay = await seeded(relay, (service, db, selfRelayId) => {
      service.createProject(owner, { key: "orchard", name: "Orchard", goal: "Fruit by autumn" });
      service.addMilestone(owner, "orchard", { key: "trees", title: "Trees" });
      service.addSlice(owner, "orchard", { milestone: "trees", key: "apple", title: "Plant the apple trees" });
      service.addSlice(owner, "orchard", { milestone: "trees", key: "quince", title: "Plant the quince", ownerVerifies: true });
      service.addSlice(owner, "orchard", { milestone: "trees", key: "pear", title: "Plant the pear" });
      service.updateProject(owner, "orchard", { state: "active" });
      const agent = (conversationId) => ({ kind: "agent", relayId: selfRelayId, conversationId, calledAs: conversationId, rights: [], lineage: [{ relayId: selfRelayId, conversationId }] });
      for (const key of ["apple", "quince"]) {
        service.setSliceState(agent(picker), "orchard", key, { state: "in_progress" });
        service.setSliceState(agent(picker), "orchard", key, { state: "implemented" });
        // Another session checks it: the apple is verified, the quince
        // stays implemented and waits on the owner's Verify.
        service.setSliceState(agent(checker), "orchard", key, { state: "verified", checkNote: `${key} rows staked and watered` });
      }
      // The quince's fold holds a link.
      service.addLink(owner, "orchard", { kind: "url", ref: "https://example.com/quince", title: "Planting guide", slice: "quince" });
      for (const id of [picker, checker]) db.prepare(`UPDATE queue SET status = 'done' WHERE conversation_id = ?`).run(id);
    });
  });

  test.afterAll(async () => {
    await relay?.stop();
    relay = null;
  });

  test("folded by default, unfold and fold kept through a reload, the owner's session button leaves the fold alone, the keyboard folds it; desktop and phone, dark and light", async ({ browser }) => {
    for (const [where, options] of VIEWS) {
      for (const theme of ["dark", "light"]) {
        const label = `${where} ${theme}`;
        const shot = (name) => test.info().outputPath(`slice-fold-${where.replace(" ", "-")}-${theme}-${name}.png`);
        const context = await browser.newContext(options);
        await context.addInitScript((value) => { window.localStorage.setItem("copilot_theme", value); }, theme);
        try {
          const page = await context.newPage();
          let projectPage = await openPage(page);
          const slice = (key) => projectPage.locator(".project-slice", { has: page.locator(".project-slice-key", { hasText: new RegExp(`^${key}$`) }) });
          const head = (key) => slice(key).locator(":scope > .project-slice-head");
          const body = (key) => slice(key).locator(":scope > .project-slice-body");

          // Folded: the head and owner line show, the rest does not.
          for (const [key, state] of [["apple", tEn("project.state.verified")], ["quince", tEn("project.state.implemented")]]) {
            await expect(head(key), `${label} ${key}`).toHaveAttribute("aria-expanded", "false");
            await expect(head(key).locator(".project-slice-chip")).toHaveText(state);
            await expect(head(key).locator(".project-slice-title")).toBeVisible();
            await expect(slice(key).locator(":scope > .project-slice-owner")).toBeVisible();
            await expect(body(key)).toBeHidden();
          }
          await expect(slice("apple").locator(".project-slice-note")).toBeHidden();
          await expect(slice("quince").locator(".project-page-link")).toBeHidden();
          await expect(head("quince").locator(".project-slice-waits")).toBeVisible();
          await expect(head("quince").locator(".project-slice-fold-warn")).toBeVisible();
          await expect(head("apple").locator(".project-slice-fold-warn")).toHaveCount(0);
          // Nothing to fold: no button, no body.
          await expect(slice("pear").locator("button.project-slice-head, .project-slice-body")).toHaveCount(0);
          await expect(slice("pear").locator(".project-slice-title")).toBeVisible();
          const overflow = await page.evaluate(() => [...document.querySelectorAll(".project-page *")].some((node) => node.getBoundingClientRect().right > window.innerWidth + 1));
          expect(overflow, `${label}: nothing wider than the screen`).toBe(false);
          await slice("apple").scrollIntoViewIfNeeded();
          await page.screenshot({ path: shot("folded") });

          // A click unfolds it; the mark goes while unfolded.
          await head("apple").click();
          await expect(head("apple")).toHaveAttribute("aria-expanded", "true");
          await expect(slice("apple").locator(".project-slice-note")).toHaveText("apple rows staked and watered");
          await expect(slice("apple").locator('[data-page-action="slice-menu"]')).toBeVisible();
          await head("quince").click();
          await expect(slice("quince").locator(".project-page-link .project-page-open-there")).toHaveText("url: Planting guide");
          await expect(head("quince").locator(".project-slice-fold-warn")).toBeHidden();
          await head("quince").click();
          await expect(head("quince").locator(".project-slice-fold-warn")).toBeVisible();
          await page.screenshot({ path: shot("unfolded") });

          // A reload keeps it unfolded, the others folded.
          projectPage = await openPage(page);
          await expect(head("apple"), `${label}: a reload keeps it`).toHaveAttribute("aria-expanded", "true");
          await expect(body("apple")).toBeVisible();
          await expect(head("quince")).toHaveAttribute("aria-expanded", "false");

          // The owner line's session button opens the session; the fold stays.
          await page.evaluate(() => { window.__openedSessions = []; window.openConversation = async (id) => { window.__openedSessions.push(id); }; });
          await slice("apple").locator('.project-slice-owner [data-page-action="open"]').click();
          expect(await page.evaluate(() => window.__openedSessions)).toEqual([picker]);
          await expect(head("apple"), `${label}: the owner button does not toggle`).toHaveAttribute("aria-expanded", "true");
          await slice("quince").locator('.project-slice-owner [data-page-action="open"]').click();
          await expect(head("quince")).toHaveAttribute("aria-expanded", "false");

          // A click folds it again; a reload keeps that.
          await head("apple").click();
          await expect(head("apple")).toHaveAttribute("aria-expanded", "false");
          projectPage = await openPage(page);
          await expect(head("apple"), `${label}: folded again, kept`).toHaveAttribute("aria-expanded", "false");
          await expect(body("apple")).toBeHidden();

          // The keyboard: Enter and Space on the focused head, a focus ring.
          await head("apple").focus();
          await page.keyboard.press("Enter");
          await expect(head("apple")).toHaveAttribute("aria-expanded", "true");
          expect(await head("apple").evaluate((node) => node.matches(":focus-visible") && getComputedStyle(node).outlineStyle), `${label}: a focus ring`).toBe("solid");
          await page.keyboard.press("Space");
          await expect(head("apple")).toHaveAttribute("aria-expanded", "false");
          await page.keyboard.press("Space");
          await expect(head("apple")).toHaveAttribute("aria-expanded", "true");
          // Folded, its body takes no focus: Tab from the apple's head goes
          // to its "…", then to its owner line's button, and on past its body.
          await page.keyboard.press("Enter");
          await expect(head("apple")).toHaveAttribute("aria-expanded", "false");
          await page.keyboard.press("Tab");
          await expect(slice("apple").locator('[data-page-action="slice-menu"]')).toBeFocused();
          await page.keyboard.press("Tab");
          await expect(slice("apple").locator('.project-slice-owner [data-page-action="open"]')).toBeFocused();
          await page.keyboard.press("Tab");
          expect(await page.evaluate(() => !!document.activeElement?.closest(".project-slice-body")), `${label}: nothing folded takes the focus`).toBe(false);
        } finally {
          await context.close();
        }
      }
    }
  });
});
