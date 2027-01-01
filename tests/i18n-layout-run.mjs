// Runs the i18n layout check (tests/i18n-layout-sweep.spec.mjs) once per locale:
//   node tests/i18n-layout-run.mjs                 the pseudo-locale en-XA
//   node tests/i18n-layout-run.mjs de ja zh-TW     those locales, one after the other
//   node tests/i18n-layout-run.mjs --out <dir> …   findings and screenshots under <dir>/<locale>
// Other arguments go to Playwright (e.g. -g settings). Exits non-zero when a run failed.
import { spawnSync } from "node:child_process";
import path from "node:path";

import { repoRoot } from "./relay-server-harness.mjs";

const args = process.argv.slice(2);
const locales = [];
const extra = [];
let out = path.join(repoRoot, "test-results", "i18n-layout");
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--out") out = path.resolve(args[++i]);
  else if (/^(en-XA|[a-z]{2}(-[A-Za-z]{2,4})?)$/.test(args[i]) && !extra.length) locales.push(args[i]);
  else extra.push(args[i]);
}
if (!locales.length) locales.push("en-XA");

let failed = 0;
for (const locale of locales) {
  const dir = path.join(out, locale);
  console.log(`\n== i18n layout: ${locale} → ${dir}`);
  const run = spawnSync(process.execPath, [path.join(repoRoot, "tests", "run-e2e.mjs"), "tests/i18n-layout-sweep.spec.mjs", "--reporter=line", ...extra], {
    cwd: repoRoot,
    stdio: "inherit",
    env: { ...process.env, OAR_LAYOUT_LOCALE: locale, OAR_LAYOUT_OUT: dir },
  });
  if (run.status !== 0) failed += 1;
  console.log(`== ${locale}: ${run.status === 0 ? "no findings" : "findings, see findings.md"} (${path.join(dir, "findings.md")})`);
}
process.exit(failed ? 1 : 0);
