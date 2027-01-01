import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { expect, test } from "@playwright/test";

import { apiOf, seeded } from "./project-seed-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";
import { escapeRe, tEn } from "./i18n-en.mjs";

/**
 * The owner's "Mark verified…" on a project's page, on a relay of its own,
 * at 1280: the slice's "…" menu offers it; its dialog takes a note and the
 * commit; the project has a repo, and the relay's own commit check runs in
 * the implementer's checkout (a git folder made here whose `origin` is the
 * project's repo, without the commit): it answers missing, which turns the
 * button into "Verify anyway"; that marks the slice verified past the failed
 * check, and the changes say "verified by the owner" with the note.
 *
 * Each step leaves a screenshot in the test's output folder, dark and light.
 */

const owner = { kind: "person" };
const DESKTOP = { viewport: { width: 1280, height: 800 } };
const NOTE = "Planted by hand; every tree stands.";
const COMMIT = "a".repeat(40);
const REPO = { url: "https://example.com/acme/orchard.git", branch: "main" };

function runGit(args, cwd, home) {
  execFileSync("git", args, {
    cwd,
    stdio: ["ignore", "ignore", "pipe"],
    // The developer's git configuration (identity, hooks, signing) stays out: an
    // empty global file (git on Windows cannot read the null device as one).
    env: { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" },
  });
}

/**
 * The implementer's checkout: a git folder whose `origin` is the project's repo;
 * COMMIT is not in it. Returns the temp folder holding it and the folder itself.
 */
function createCheckout() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "owner-verify-e2e-")));
  fs.writeFileSync(path.join(base, "gitconfig"), "");
  const dir = path.join(base, "repo");
  fs.mkdirSync(dir);
  runGit(["init", "--quiet", "--initial-branch", REPO.branch], dir, base);
  runGit(["remote", "add", "origin", REPO.url], dir, base);
  return { base, dir };
}

test.describe.serial("the owner's Mark verified on a project's page", () => {
  test.describe.configure({ timeout: 180_000 });

  let relay = null;
  let checkout = null;
  const api = (...args) => apiOf(relay)(...args);

  test.beforeAll(async () => {
    checkout = createCheckout();
    relay = await startRelayServer({ token: randomUUID() });
    const queued = await api("/api/message", { method: "POST", body: { text: `orchard picker ${Date.now()}`, relayMode: "agent", model: "gpt-5.4-mini" } });
    expect(queued.status, JSON.stringify(queued.payload)).toBe(200);
    const picker = queued.payload.conversationId;
    relay = await seeded(relay, (service, db, selfRelayId) => {
      service.createProject(owner, { key: "orchard", name: "Orchard", goal: "Fruit by autumn", repo: REPO });
      service.addMilestone(owner, "orchard", { key: "trees", title: "Trees" });
      service.addSlice(owner, "orchard", { milestone: "trees", key: "apple", title: "Plant the apple trees" });
      service.addSlice(owner, "orchard", { milestone: "trees", key: "pear", title: "Plant the pear", state: "ready" });
      service.updateProject(owner, "orchard", { state: "active" });
      const agent = { kind: "agent", relayId: selfRelayId, conversationId: picker, calledAs: picker, rights: [], lineage: [{ relayId: selfRelayId, conversationId: picker }] };
      service.setSliceState(agent, "orchard", "apple", { state: "in_progress" });
      service.setSliceState(agent, "orchard", "apple", { state: "implemented", commit: COMMIT });
      db.prepare(`UPDATE queue SET status = 'done' WHERE conversation_id = ?`).run(picker);
      // The implementer's session works in that checkout: the check runs there.
      db.prepare("UPDATE conversations SET runtime_workspace_root_path = ?, configured_workspace_root_path = ? WHERE id = ?").run(checkout.dir, checkout.dir, picker);
    });
  });

  test.afterAll(async () => {
    await relay?.stop();
    relay = null;
    if (checkout) fs.rmSync(checkout.base, { recursive: true, force: true });
  });

  test("Mark verified with a note, past a failed check: the slice is verified and the changes say so", async ({ browser }) => {
    const context = await browser.newContext(DESKTOP);
    const page = await context.newPage();
    const theme = (name) => page.evaluate((value) => {
      if (value === "light") document.documentElement.setAttribute("data-theme", "light");
      else document.documentElement.removeAttribute("data-theme");
    }, name);
    const shots = async (name) => {
      for (const name2 of ["dark", "light"]) {
        await theme(name2);
        await page.screenshot({ path: test.info().outputPath(`owner-verify-${name}-${name2}.png`) });
      }
      await theme("dark");
    };
    try {
      await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
      await page.waitForFunction(() => typeof window.toggleProjectsView === "function");
      await expect(page.locator("#startup-loading")).toHaveCount(0);
      const view = page.locator(".projects-view");
      const root = page.locator(".project-page");
      await expect(async () => {
        if (await view.isVisible()) await view.locator(".project-row", { hasText: "Orchard" }).locator(".project-name").click({ timeout: 2_000 });
        else if (!(await root.isVisible())) await page.evaluate(() => window.toggleProjectsView());
        await expect(root.locator(".project-page-name")).toHaveText("Orchard", { timeout: 2_000 });
      }).toPass({ timeout: 30_000 });
      const apple = root.locator(".project-slice", { has: page.locator(".project-slice-key", { hasText: /^apple$/ }) });
      const menu = page.locator("body > .context-menu");
      const dialog = page.locator("dialog[open]");

      await apple.locator('[data-page-action="slice-menu"]').click();
      await expect(menu.locator("button", { hasText: new RegExp("^" + escapeRe(tEn("project.sliceMenu.verify")) + "$") })).toBeVisible();
      await shots("menu");
      await menu.locator("button", { hasText: new RegExp("^" + escapeRe(tEn("project.sliceMenu.verify")) + "$") }).click();
      await expect(dialog.locator(".project-reopen-title")).toHaveText("Mark apple verified");
      await expect(dialog.locator('[name="commit"]')).toHaveValue(COMMIT);
      await dialog.locator('[name="note"]').fill(NOTE);
      await shots("dialog");

      // The relay's own check: the commit is not in the checkout, so it fails and the dialog asks once.
      const answers = [];
      page.on("response", (response) => {
        if (/\/api\/projects\/[^/]+\/slices\/[^/]+\/verify$/.test(new URL(response.url()).pathname)) answers.push(response.status());
      });
      await dialog.locator(".project-reopen-submit").click();
      await expect(dialog.locator(".project-reopen-submit")).toHaveText(tEn("project.verifyDialog.anyway"));
      await expect(dialog.locator(".project-reopen-error")).toHaveText("The commit check failed: not found in the verifier's checkout. Verify anyway, or Cancel.");
      expect(answers).toEqual([409]);
      await expect(apple.locator(".project-slice-chip")).toHaveText(tEn("project.state.implemented"));
      await shots("verify-anyway");

      await dialog.locator(".project-reopen-submit").click();
      await expect(dialog).toHaveCount(0);
      await expect(apple.locator(".project-slice-chip")).toHaveText(tEn("project.state.verified"));
      await expect(root.locator('[data-block="changes"] .project-page-change-text', { hasText: "apple: Implemented → Verified" }))
        .toHaveText([`apple: Implemented → Verified, verified by the owner, verified anyway (its commit was not found in the checkout): ${NOTE}`]);
      await root.locator('[data-block="changes"]').scrollIntoViewIfNeeded();
      await shots("history");

      const read = await api("/api/projects/orchard");
      expect(read.status).toBe(200);
      const shown = read.payload.milestones[0].slices.find((row) => row.key === "apple");
      expect(answers).toEqual([409, 200]);
      expect([shown.state, shown.verified.byOwner, shown.verified.note, shown.verified.overridden, shown.verified.check.result, shown.commitCheck])
        .toEqual(["verified", true, NOTE, true, "missing", "missing"]);
    } finally {
      await context.close();
    }
  });
});
