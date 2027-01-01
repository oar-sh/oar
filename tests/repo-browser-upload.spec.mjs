import { expect, test } from "@playwright/test";
import { relayToken } from "./e2e-env.mjs";
import { tEn } from "./i18n-en.mjs";

const replaceText = (name) => tEn("explorer.replace.lead", { name }).replace(/<[^>]+>/g, "");

// Explorer upload: the toolbar button's file picker with Replace / Skip for a
// name already there, a folder name that is never replaced, and files dropped
// on the open folder (a synthetic drop event).
//
// The listings and the upload route are stubbed via page.route against an
// in-memory tree, so the spec never touches the host filesystem.
// platform-agnostic: the stub paths are opaque strings to the client.

function makeTree() {
  return new Map([
    ["", { type: "dir", children: ["alpha", "notes.md"] }],
    ["alpha", { type: "dir", children: ["beta", "readme.md"] }],
    ["alpha/beta", { type: "dir", children: [] }],
    ["alpha/readme.md", { type: "file", body: "old" }],
    ["notes.md", { type: "file", body: "notes" }],
  ]);
}

function nodeFor(tree, pathValue) {
  const entry = tree.get(pathValue);
  if (!entry || entry.type !== "dir") return null;
  return {
    path: pathValue,
    name: pathValue.split("/").pop() || "repo",
    type: "dir",
    childrenLoaded: true,
    lazy: false,
    children: entry.children.map((childName) => {
      const childPath = pathValue ? `${pathValue}/${childName}` : childName;
      const child = tree.get(childPath);
      return child.type === "dir"
        ? { path: childPath, name: childName, type: "dir", children: [], childrenLoaded: false, lazy: true }
        : { path: childPath, name: childName, type: "file", size: String(child.body || "").length, previewKind: "code", ext: `.${childName.split(".").pop()}` };
    }),
  };
}

// The upload route with the relay's answers: 409 exists without overwrite,
// 409 directory for a folder, else the file is stored.
function installStubs(page, tree, log) {
  const json = (route, body, status = 200) => route.fulfill({ status, json: body });
  return Promise.all([
    page.route("**/api/repo/tree*", (route) => json(route, { ok: true, rootName: "repo", nodeCount: 1, maxNodes: 5000, truncated: false, root: nodeFor(tree, "") })),
    page.route("**/api/repo/list*", (route) => {
      const url = new URL(route.request().url());
      return json(route, { ok: true, node: nodeFor(tree, url.searchParams.get("path") || "") });
    }),
    page.route("**/api/repo/upload*", (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const folder = url.searchParams.get("path") || "";
      const name = url.searchParams.get("name") || "";
      const overwrite = url.searchParams.get("overwrite") === "1";
      const body = request.postDataBuffer()?.toString("utf8") ?? "";
      log.push({ folder, name, overwrite, body, type: request.headers()["content-type"] });
      const target = folder ? `${folder}/${name}` : name;
      const existing = tree.get(target);
      if (existing?.type === "dir") return json(route, { error: "A folder has that name", directory: true }, 409); // i18n-ignore: a fake relay answer
      if (existing && !overwrite) return json(route, { error: "That name is already taken", exists: true }, 409);
      if (!existing) tree.get(folder).children.push(name);
      tree.set(target, { type: "file", body });
      return json(route, { ok: true, path: target, size: body.length });
    }),
  ]);
}

const textFile = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });

test.describe("Repo browser upload", () => {
  const token = relayToken();
  let tree;
  let log;

  test.beforeEach(async ({ page }) => {
    tree = makeTree();
    log = [];
    await installStubs(page, tree, log);
    await page.goto(`/?token=${encodeURIComponent(token)}`);
    await page.waitForLoadState("networkidle");
    await page.waitForFunction(() => typeof window.openRepoBrowser === "function");
    await page.evaluate(() => window.openRepoBrowser());
    await expect(page.locator("#repo-browser-modal")).toHaveClass(/visible/);
    await page.locator('#repo-tree [data-repo-open-dir="alpha"]').click();
    await expect(page.locator("#repo-folder")).toContainText("readme.md");
  });

  test("the Upload button uploads the picked files; Replace and Skip decide per file, a folder name is refused", async ({ page }, testInfo) => {
    const button = page.locator("#repo-upload-btn");
    await expect(button).toBeEnabled();
    await expect(button).toHaveText(tEn("shell.repoBrowser.upload"));
    await page.locator("#repo-browser-modal .repo-browser-dialog").screenshot({ path: testInfo.outputPath("explorer-upload.png") });

    // Round 1: readme.md is listed → asked → Replace; fresh.txt goes up as it is.
    let chooser = page.waitForEvent("filechooser");
    await button.click();
    await (await chooser).setFiles([textFile("readme.md", "new readme"), textFile("fresh.txt", "fresh")]);
    const modal = page.locator("#summary-modal");
    await expect(modal).toHaveClass(/visible/);
    await expect(modal).toContainText(replaceText("readme.md"));
    await modal.locator('[data-repo-replace-choice="replace"]').click();
    await expect(page.locator('#repo-folder [data-repo-open-file="alpha/fresh.txt"]')).toBeVisible();
    await expect(page.locator("#relay-toast")).toContainText(tEn("explorer.upload.uploaded", { count: 2 }));
    expect(log.map(({ name, overwrite, body }) => [name, overwrite, body])).toEqual([["readme.md", true, "new readme"], ["fresh.txt", false, "fresh"]]);
    expect(log.every((entry) => entry.folder === "alpha" && entry.type === "application/octet-stream")).toBe(true);

    // Round 2: Skip leaves readme.md alone and the next file still goes; the
    // folder name is refused without a request or a question.
    log.length = 0;
    chooser = page.waitForEvent("filechooser");
    await button.click();
    await (await chooser).setFiles([textFile("readme.md", "third"), textFile("beta", "x"), textFile("other.md", "other")]);
    await expect(modal).toContainText(replaceText("readme.md"));
    await modal.locator('[data-repo-replace-choice="skip"]').click();
    await expect(page.locator('#repo-folder [data-repo-open-file="alpha/other.md"]')).toBeVisible();
    await expect(page.locator("#relay-toast")).toContainText([
      tEn("explorer.upload.uploaded", { count: 1 }),
      tEn("explorer.upload.skipped", { count: 1 }),
      tEn("explorer.upload.failedCount", { count: 1, errors: tEn("common.sep.label", { label: "beta", value: tEn("explorer.upload.folderExists") }) }),
    ].reduce((a, b) => tEn("common.sep.list", { a, b })));
    await expect(modal).not.toHaveClass(/visible/);
    expect(log.map(({ name, overwrite }) => [name, overwrite])).toEqual([["other.md", false]]);
    expect(tree.get("alpha/readme.md").body).toBe("new readme");
  });

  test("files dropped on the open folder upload there with a drop highlight; a folder in the drop is refused", async ({ page }) => {
    const pane = page.locator("#repo-folder");
    const dataTransfer = await page.evaluateHandle(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["dropped"], "dropped.txt", { type: "text/plain" }));
      return transfer;
    });
    await pane.dispatchEvent("dragenter", { dataTransfer });
    await expect(pane).toHaveClass(/repo-drop-active/);
    await pane.dispatchEvent("drop", { dataTransfer });
    await expect(pane).not.toHaveClass(/repo-drop-active/);
    await expect(page.locator('#repo-folder [data-repo-open-file="alpha/dropped.txt"]')).toBeVisible();
    expect(log.map(({ folder, name, body }) => [folder, name, body])).toEqual([["alpha", "dropped.txt", "dropped"]]);

    // A drop whose entry is a folder: nothing is sent, a short message says why.
    log.length = 0;
    await page.evaluate(() => {
      const pane = document.getElementById("repo-folder");
      const folderItem = { kind: "file", webkitGetAsEntry: () => ({ isDirectory: true }), getAsFile: () => null };
      const event = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], items: [folderItem], files: [] } });
      pane.dispatchEvent(event);
    });
    await expect(page.locator("#relay-toast")).toContainText(tEn("explorer.upload.folderDropped"));
    expect(log).toEqual([]);
  });
});
