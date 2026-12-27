/**
 * What a global install of a release gets: the tarball
 * scripts/pack-release.mjs writes (HEAD with npm-shrinkwrap.json made from
 * pnpm-lock.yaml), installed with `npm i -g @oar-sh/oar@<version>` into a
 * temp prefix the way the oar.sh installers and `oar update` run it.
 *
 * npm follows a package's shrinkwrap only when the registry's manifest says
 * `_hasShrinkwrap: true`, which registry.npmjs.org sets for a published
 * tarball that holds npm-shrinkwrap.json; npm never looks for it in a tarball
 * installed by path. So the install goes through a registry on 127.0.0.1
 * that serves the packed tarball with that flag and passes every other
 * request on to the registry npm is configured with.
 *
 *  - npm 11: the installed tree is exactly the shrinkwrap's runtime
 *    packages, at its versions and places (express's and socket.io's
 *    dependencies included), none of its devDependencies;
 *  - npm 12 ignores a shrinkwrap inside a package: the direct dependencies
 *    are the exact pins of package.json, the rest resolves afresh (how far it
 *    is from the shrinkwrap is printed, not judged);
 *  - on both: the package's bin is linked (the shrinkwrap carries no in:
 *    npm reads it from the package), no installed package declares an install
 *    script and (outside
 *    Windows) npm starts none; better-sqlite3's prebuilt binary loads without
 *    a node-gyp build.
 *
 * Needs the npm registry, so it is not part of `npm test`:
 *
 *   node --test tests/npm-policy/packed-install.test.mjs
 *
 * OAR_TEST_NPM_CLI (a path to npm-cli.js) picks the npm that installs, else
 * the npm beside this Node; OAR_PACK_NPM_CLI the npm that packs (npm 11:
 * npm 12 never packs a shrinkwrap), else the installing one. Or point
 * OAR_PACKED_UPDATE_NEW_TGZ at a tarball pack-release.mjs wrote. Everything,
 * an npm cache of its own included, lives under OAR_PACKED_UPDATE_TMP (else
 * the OS temp folder), removed at the end. Without a registry the test is
 * skipped, with the reason.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";

import { packRelease } from "../../scripts/pack-release.mjs";
import { TAR, hostlessEnv, npm, npmVersion, run } from "./npm-cli.mjs";

const NEW_TGZ = process.env.OAR_PACKED_UPDATE_NEW_TGZ ? path.resolve(process.env.OAR_PACKED_UPDATE_NEW_TGZ) : "";
const PACKAGE_NAME = "@oar-sh/oar";
const SLOW = { timeout: 15 * 60_000 };
const DAY_MS = 24 * 60 * 60_000;
const tmpBase = path.resolve(process.env.OAR_PACKED_UPDATE_TMP || os.tmpdir());

let root = "";
let registry = null;

// host-platform: a global prefix on Windows has no lib/.
const packageDirOf = (prefix) => (process.platform === "win32" // host-platform: the packed install runs on this host
  ? path.join(prefix, "node_modules", ...PACKAGE_NAME.split("/"))
  : path.join(prefix, "lib", "node_modules", ...PACKAGE_NAME.split("/")));

/**
 * A registry on 127.0.0.1: the packument and the tarball of `pkgName`, with
 * `_hasShrinkwrap` as registry.npmjs.org computes it, and every other
 * request passed on to `upstream`. `failures` counts requests upstream could
 * not answer at all (no network).
 */
async function startRegistry({ upstream, pkgName, manifest, tgz, hasShrinkwrap }) {
  const tarball = fs.readFileSync(tgz);
  const tarballPath = `/${pkgName}/-/${pkgName.split("/").pop()}-${manifest.version}.tgz`;
  const state = { failures: 0, served: 0 };
  const upstreamBase = upstream.replace(/\/+$/, "");
  const server = http.createServer((req, res) => {
    const wanted = decodeURIComponent(req.url.split("?")[0]);
    if (wanted === `/${pkgName}`) {
      const { port } = server.address();
      // Published 30 days ago: a min-release-age in the user's npm config
      // must not refuse the build under test.
      const published = new Date(Date.now() - 30 * DAY_MS).toISOString();
      const doc = {
        name: pkgName,
        "dist-tags": { latest: manifest.version },
        time: { created: published, modified: published, [manifest.version]: published },
        versions: {
          [manifest.version]: {
            ...manifest,
            _id: `${pkgName}@${manifest.version}`,
            _hasShrinkwrap: hasShrinkwrap,
            dist: {
              tarball: `http://127.0.0.1:${port}${tarballPath}`,
              integrity: `sha512-${crypto.createHash("sha512").update(tarball).digest("base64")}`,
              shasum: crypto.createHash("sha1").update(tarball).digest("hex"),
            },
          },
        },
      };
      state.served += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(doc));
      return;
    }
    if (wanted === tarballPath) {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": tarball.length });
      res.end(tarball);
      return;
    }
    const target = new URL(`${upstreamBase}${req.url}`);
    const client = target.protocol === "https:" ? https : http;
    const headers = { ...req.headers, host: target.host };
    delete headers.authorization;
    const forward = client.request(target, { method: req.method, headers }, (answer) => {
      res.writeHead(answer.statusCode || 502, answer.headers);
      answer.pipe(res);
    });
    forward.on("error", (error) => {
      state.failures += 1;
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end(`upstream ${upstreamBase}: ${error.code || error.message}`);
    });
    req.pipe(forward);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}/`, state, close: () => new Promise((resolve) => server.close(resolve)) };
}

// Every installed package below `dir`, as the lock keys it
// ("node_modules/a", "node_modules/a/node_modules/b", "node_modules/@s/c").
function installedPackages(dir, prefix = "") {
  const found = new Map();
  const modules = path.join(dir, "node_modules");
  if (!fs.existsSync(modules)) return found;
  for (const name of fs.readdirSync(modules)) {
    if (name.startsWith(".")) continue;
    const names = name.startsWith("@")
      ? fs.readdirSync(path.join(modules, name)).map((inner) => `${name}/${inner}`)
      : [name];
    for (const full of names) {
      const packageDir = path.join(modules, ...full.split("/"));
      const manifest = path.join(packageDir, "package.json");
      if (!fs.existsSync(manifest)) continue;
      const key = `${prefix}node_modules/${full}`;
      found.set(key, JSON.parse(fs.readFileSync(manifest, "utf8")).version);
      for (const [nestedKey, version] of installedPackages(packageDir, `${key}/`)) found.set(nestedKey, version);
    }
  }
  return found;
}

const byKey = (map) => [...map].sort(([a], [b]) => a.localeCompare(b));

before(() => {
  fs.mkdirSync(tmpBase, { recursive: true });
  root = fs.mkdtempSync(path.join(tmpBase, "oar-packed-install-"));
});

after(async () => {
  await registry?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

test("a global install of the published package gets the tested runtime tree", SLOW, async (t) => {
  const version = await npmVersion();
  const major = Number(version.split(".")[0]);
  t.diagnostic(`installing with npm ${version}`);
  const packEnv = { ...process.env, OAR_PACK_NPM_CLI: process.env.OAR_PACK_NPM_CLI || process.env.OAR_TEST_NPM_CLI || "" };
  // The trust check is scripts/npm-trust-check.test.mjs's and
  // pack-release.test.mjs's; this test is about the install.
  const tgz = NEW_TGZ || await packRelease({ out: path.join(root, "pack"), env: packEnv, trustCheck: async () => [] });
  // What the registry reads from a published tarball.
  const { stdout: listing } = await run(TAR, ["-tzf", tgz]);
  const files = listing.split(/\r?\n/);
  assert.ok(files.includes("package/npm-shrinkwrap.json"), "the tarball holds npm-shrinkwrap.json");
  for (const absent of ["package/.npmrc", "package/package-lock.json", "package/pnpm-lock.yaml", "package/pnpm-workspace.yaml"]) assert.ok(!files.includes(absent), `the tarball holds ${absent}`);
  const unpacked = path.join(root, "unpacked");
  fs.mkdirSync(unpacked, { recursive: true });
  await run(TAR, ["-xzf", tgz, "-C", unpacked, "package/package.json", "package/npm-shrinkwrap.json"]);
  const manifest = JSON.parse(fs.readFileSync(path.join(unpacked, "package", "package.json"), "utf8"));
  const shrinkwrap = JSON.parse(fs.readFileSync(path.join(unpacked, "package", "npm-shrinkwrap.json"), "utf8"));

  // The user's own npm config stays out (an empty one); the registry is the
  // default one unless the environment names a proxy.
  const userconfig = path.join(root, "empty-npmrc");
  fs.writeFileSync(userconfig, "");
  const { stdout: upstreamOut } = await npm(["config", "get", "registry", "--userconfig", userconfig], { cwd: root });
  registry = await startRegistry({ upstream: upstreamOut.trim(), pkgName: PACKAGE_NAME, manifest, tgz, hasShrinkwrap: true });

  const prefix = path.join(root, "prefix");
  fs.mkdirSync(prefix, { recursive: true });
  // Every script npm starts goes through this shell, which notes it first.
  const scriptLog = path.join(root, "scripts-run.log");
  const recordScripts = [];
  if (process.platform !== "win32") { // host-platform: the packed install runs on this host
    const shell = path.join(root, "record-script.sh");
    fs.writeFileSync(shell, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(scriptLog)}\nexec /bin/sh "$@"\n`, { mode: 0o755 });
    recordScripts.push("--script-shell", shell);
  }
  try {
    await npm([
      "install", "-g", "--prefix", prefix, "--registry", registry.url, "--cache", path.join(root, "npm-cache"), "--userconfig", userconfig,
      "--no-audit", "--no-fund", "--foreground-scripts", ...recordScripts, `${PACKAGE_NAME}@${manifest.version}`,
    ], { cwd: root, env: { ...hostlessEnv(), OAR_STATE_ROOT: path.join(root, "state") } });
  } catch (error) {
    if (registry.state.failures) return t.skip(`the npm registry ${upstreamOut.trim()} cannot be reached`);
    throw error;
  }
  assert.ok(registry.state.served > 0, "npm asked the test's registry for the package");

  const runtime = new Map(Object.entries(shrinkwrap.packages)
    .filter(([key]) => key)
    .map(([key, entry]) => [key, entry.version]));
  assert.ok(runtime.has("node_modules/express") && runtime.has("node_modules/socket.io"), "the shrinkwrap holds the runtime tree");
  assert.ok(Object.values(shrinkwrap.packages).every((entry) => !entry.dev), "the shipped shrinkwrap holds no devDependency");

  const pkg = packageDirOf(prefix);
  const installed = installedPackages(pkg);
  for (const [name, spec] of Object.entries(manifest.dependencies)) {
    assert.equal(installed.get(`node_modules/${name}`), spec, `${name}: the exact pin of package.json`);
  }
  for (const name of Object.keys(manifest.devDependencies || {})) {
    assert.ok(!installed.has(`node_modules/${name}`), `${name} is a devDependency and was installed`);
  }
  if (major < 12) {
    assert.deepEqual(byKey(installed), byKey(runtime), "the installed tree is the shrinkwrap's runtime packages, at its versions and places");
  } else {
    const differs = [...new Set([...installed.keys(), ...runtime.keys()])].filter((key) => installed.get(key) !== runtime.get(key));
    t.diagnostic(`npm ${version} ignores the shrinkwrap: ${installed.size} packages installed, ${differs.length} differ from it${differs.length ? ` (${differs.slice(0, 10).map((key) => `${key} ${installed.get(key) ?? "-"} vs ${runtime.get(key) ?? "-"}`).join(", ")})` : ""}`);
  }

  // The bin npm links from the package's own package.json.
  assert.deepEqual(Object.keys(manifest.bin || {}), ["oar"], "the package has one bin, oar");
  if (process.platform === "win32") { // host-platform: the packed install runs on this host
    assert.ok(fs.existsSync(path.join(prefix, "oar.cmd")), "npm linked no oar.cmd into the prefix");
  } else {
    assert.equal(fs.realpathSync(path.join(prefix, "bin", "oar")), fs.realpathSync(path.join(pkg, manifest.bin.oar)), "prefix/bin/oar is not the package's bin");
  }

  // No install script: none declared, none run.
  const withScripts = [...installed.keys()].filter((key) => {
    const { scripts = {} } = JSON.parse(fs.readFileSync(path.join(pkg, ...key.split("/"), "package.json"), "utf8"));
    return ["preinstall", "install", "postinstall"].some((name) => scripts[name]);
  });
  assert.deepEqual(withScripts, [], "installed packages that declare an install script");
  if (recordScripts.length) {
    assert.equal(fs.existsSync(scriptLog) ? fs.readFileSync(scriptLog, "utf8") : "", "", "scripts npm ran during the install");
  }

  // The prebuilt SQLite binding, with no node-gyp build behind it.
  assert.ok(!fs.existsSync(path.join(pkg, "node_modules", "better-sqlite3", "build")), "node-gyp built better-sqlite3 (its shrinkwrap entry lost \"gypfile\": false?)");
  const { stdout } = await run(process.execPath, ["-e", "const D = require('better-sqlite3'); process.stdout.write(String(new D(':memory:').prepare('select 41 + 1 as x').get().x));"], { cwd: pkg });
  assert.equal(stdout, "42");
});
