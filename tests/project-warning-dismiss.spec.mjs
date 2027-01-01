import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { seeded } from "./project-seed-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";
import { tEn } from "./i18n-en.mjs";

/**
 * The owner dismisses a commit-check warning on the project page:
 *
 * - a verified slice whose commit check did not find the commit shows the
 *   warning with Dismiss… beside it;
 * - the dialog asks why; once sent, the warning and the head's count are
 *   gone, the slice shows "Dismissed by the owner …" with Undo, and the
 *   history names it;
 * - Undo brings the warning back.
 */

const DESKTOP = { width: 1280, height: 800 };
const owner = { kind: "person" };
const COMMIT = "a".repeat(40);

test.describe.serial("dismissing a commit-check warning", () => {
  test.describe.configure({ timeout: 180_000 });

  let relay = null;

  async function openPage(page) {
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForFunction(() => typeof window.toggleProjectsView === "function");
    await expect(page.locator("#startup-loading")).toHaveCount(0);
    const view = page.locator(".projects-view");
    await expect(async () => {
      if (!(await view.isVisible())) await page.evaluate(() => window.toggleProjectsView());
      await expect(view).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    await view.locator(".project-row", { hasText: "Orchard" }).locator(".project-name").click();
    const projectPage = page.locator(".project-page");
    await expect(projectPage.locator(".project-page-head")).toBeVisible();
    return projectPage;
  }

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });
    relay = await seeded(relay, (service, db) => {
      service.createProject(owner, { key: "orchard", name: "Orchard", goal: "Fruit trees" });
      service.updateProject(owner, "orchard", { state: "active", repo: { url: "https://example.com/example-org/demo.git", branch: "main" } });
      service.addMilestone(owner, "orchard", { key: "plant", title: "Planting" });
      service.addSlice(owner, "orchard", { milestone: "plant", key: "apple", title: "Plant apples" });
      service.setSliceState(owner, "orchard", "apple", { state: "in_progress" });
      service.setSliceState(owner, "orchard", "apple", { state: "implemented", commit: COMMIT });
      service.setSliceState(owner, "orchard", "apple", { state: "verified", commit: COMMIT, note: "looked at it" });
      // Its commit lives in another repository: the check does not find it.
      const row = db.prepare("SELECT id, verified_json FROM project_slices WHERE key = 'apple'").get();
      const verified = { ...JSON.parse(row.verified_json), commit: COMMIT, check: { result: "missing", commit: COMMIT, checkedAt: new Date().toISOString() } };
      db.prepare("UPDATE project_slices SET commit_check = 'missing', verified_json = ? WHERE id = ?").run(JSON.stringify(verified), row.id);
    });
  });

  test.afterAll(async () => {
    await relay?.stop();
    relay = null;
  });

  test("Dismiss… asks why, hides the warning for this commit, shows the dismissal with Undo; Undo brings it back", async ({ page }) => {
    await page.setViewportSize(DESKTOP);
    const projectPage = await openPage(page);
    const slice = projectPage.locator(".project-slice", { has: page.locator(".project-slice-key", { hasText: "apple" }) });
    await expect(projectPage.locator(".project-page-head > .project-warn-badge")).toHaveText("⚠ 1 warning");
    await slice.locator(".project-slice-head").click();
    await expect(slice.locator(".project-slice-warning")).toHaveText("The commit check did not find the commit.");

    await slice.locator('[data-page-action="warning-dismiss"]').click();
    const dialog = page.locator("dialog.project-warning-dismiss-dialog");
    await expect(dialog).toBeVisible();
    await dialog.locator(".project-reopen-submit").click();
    await expect(dialog.locator(".project-reopen-error")).toHaveText(tEn("project.notice.dismissWhy"));
    await dialog.locator('textarea[name="note"]').fill("its commit is in another repository");
    await dialog.locator(".project-reopen-submit").click();
    await expect(dialog).toHaveCount(0);

    await expect(projectPage.locator(".project-page-head > .project-warn-badge")).toHaveCount(0);
    await expect(slice.locator(".project-slice-warning")).toHaveCount(0);
    await expect(slice.locator(".project-slice-dismissed-item")).toHaveText("Dismissed by the owner (commit check): its commit is in another repository");
    await expect(projectPage.locator('[data-block="changes"]')).toContainText("apple: warning dismissed by the owner (commit check): its commit is in another repository");

    await slice.locator('[data-page-action="warning-undismiss"]').click();
    await expect(slice.locator(".project-slice-warning")).toHaveText("The commit check did not find the commit.");
    await expect(slice.locator(".project-slice-dismissed-item")).toHaveCount(0);
    await expect(projectPage.locator(".project-page-head > .project-warn-badge")).toHaveText("⚠ 1 warning");
  });
});
