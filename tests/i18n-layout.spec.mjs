import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import { relayToken } from "./e2e-env.mjs";
import { englishCatalog } from "./i18n-en.mjs";

// Playwright takes these only at the top level (they force a new worker).
test.use({ screenshot: "off", video: "off", trace: "off" });

/**
 * Layout in each app language, on a phone (390x844) and a desktop (1440x900):
 * the screens of a translated area open without page-wide horizontal
 * overflow, their labels and buttons are not clipped, and no text the
 * language's catalog translates is still shown in English.
 *
 * The language comes from the per-device setting (localStorage oar_locale)
 * before the page loads. A language whose catalogs are not translated yet
 * still runs: it falls back to English and the untranslated check skips the
 * keys it has no text for.
 *
 * SCREENS lists the screens per area; a lane adds its area's screens when it
 * translates the area.
 *
 * Screenshots of the main screens in every locale, for a person to look at:
 * `node tests/i18n-preview-run.mjs` (opt-in; tests/i18n-preview-capture.spec.mjs).
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CATALOG_DIR = path.join(REPO_ROOT, "server/public/app/i18n");
const LOCALES = [
  { locale: "de", file: "de" },
  { locale: "es", file: "es" },
  { locale: "fr", file: "fr" },
  { locale: "ja", file: "ja" },
  { locale: "zh-CN", file: "zh-cn" },
  { locale: "zh-TW", file: "zh-tw" },
];
const VIEWPORTS = [
  { name: "phone", use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
  { name: "desktop", use: { viewport: { width: 1440, height: 900 } } },
];

async function openSettings(page, tab, panel) {
  await page.evaluate((wanted) => window.openSettingsModal(wanted), tab);
  await expect(page.locator("#settings-modal")).toHaveClass(/visible/);
  const root = page.locator(panel);
  await expect(root).toBeVisible();
  return root;
}

async function openAbout(page) {
  const trigger = page.locator("#chat-actions-menu-btn");
  await trigger.click();
  await page.locator("#chat-menu-about").click();
  const modal = page.locator("#summary-modal");
  await expect(modal).toHaveClass(/visible/);
  await expect(modal).toHaveAttribute("data-kind", "about");
  await expect(page.locator('#summary-modal-body [data-about-section="build"]')).toBeVisible();
  return modal;
}

// area → screens: { name, open(page) → the root element to check }
const SCREENS = {
  general: [
    { name: "about", open: openAbout },
    { name: "settings-general", open: (page) => openSettings(page, "general", "#settings-panel-general") },
    { name: "settings-browser-link", open: (page) => openSettings(page, "browser-link", "#settings-panel-browser-link") },
    { name: "settings-mcp-servers", open: (page) => openSettings(page, "mcp-servers", "#settings-panel-mcp-servers") },
  ],
};

function readCatalog(area, file) {
  try {
    return JSON.parse(fs.readFileSync(path.join(CATALOG_DIR, area, `${file}.json`), "utf8"));
  } catch {
    return {};
  }
}

/** English texts the locale translates differently, longer than one word. */
function untranslatedCandidates(area, file) {
  const english = englishCatalog();
  const local = readCatalog(area, file);
  const texts = new Set();
  for (const [key, text] of Object.entries(english)) {
    if (!key.startsWith(`${area}.`) || text.includes("{")) continue;
    if (!/\s/.test(text.trim())) continue;
    if (typeof local[key] === "string" && local[key] !== text) texts.add(text.trim());
  }
  return [...texts];
}

/** Page-wide horizontal overflow and clipped text inside root. */
async function layoutProblems(root) {
  return root.evaluate((element) => {
    const problems = [];
    const doc = element.ownerDocument;
    const width = doc.defaultView.innerWidth;
    if (doc.documentElement.scrollWidth > width + 1) {
      problems.push(`the page scrolls sideways: ${doc.documentElement.scrollWidth} > ${width}`);
    }
    const clipping = new Set(["hidden", "clip"]);
    for (const node of element.querySelectorAll("button, label, h1, h2, h3, h4, legend, summary, th, [role=tab], .settings-section-title")) {
      const style = doc.defaultView.getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden" || !node.offsetParent) continue;
      const text = (node.textContent || "").trim();
      if (!text) continue;
      // An ellipsis the CSS asks for is a design choice, not a clip.
      if (style.textOverflow === "ellipsis") continue;
      const box = node.getBoundingClientRect();
      if (box.right > width + 1) problems.push(`"${text.slice(0, 40)}" runs past the viewport (${Math.round(box.right)} > ${width})`);
      if (clipping.has(style.overflowX) && node.scrollWidth > node.clientWidth + 1) {
        problems.push(`"${text.slice(0, 40)}" is clipped (${node.scrollWidth} > ${node.clientWidth})`);
      }
    }
    return problems;
  });
}

for (const { locale, file } of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test.describe(`i18n layout: ${locale} on a ${viewport.name}`, () => {
      test.use({ ...viewport.use, locale });
      test.describe.configure({ timeout: 120_000 });

      test.beforeEach(async ({ page }) => {
        await page.addInitScript((value) => {
          try { window.localStorage.setItem("oar_locale", value); } catch {}
        }, locale);
        await page.goto(`/?token=${encodeURIComponent(relayToken())}`);
        await page.waitForLoadState("networkidle");
        await page.waitForFunction(() => typeof window.openSettingsModal === "function");
        await expect(page.locator("html")).toHaveAttribute("lang", locale);
      });

      for (const [area, screens] of Object.entries(SCREENS)) {
        const leftovers = untranslatedCandidates(area, file);
        for (const screen of screens) {
          test(`${area}: ${screen.name}`, async ({ page }) => {
            const root = await screen.open(page);
            expect(await layoutProblems(root), "no overflow or clipped text").toEqual([]);
            const shown = await root.innerText();
            const english = leftovers.filter((text) => shown.includes(text));
            expect(english, "no text shown in English that the catalog translates").toEqual([]);
          });
        }
      }
    });
  }
}
