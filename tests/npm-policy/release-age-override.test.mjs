/**
 * The 21-day release age of the repository's .npmrc, and the way around it
 * for an urgent fix (DEVELOPING.md, "An urgent fix younger than 21 days"):
 *
 *   npm install --save-exact <pkg>@<version> --min-release-age-exclude=<pkg>
 *
 * A project with the repository's .npmrc, byte for byte, installs from a
 * registry on 127.0.0.1 that serves made-up packages, each with a version
 * published 60 days ago and one published 2 days ago:
 *
 *  - without a version npm picks the old one; the young one is refused;
 *  - the recipe installs the young one, and only that package skips the
 *    rule: a new dependency it brings still resolves to its old version;
 *  - the recipe changes neither .npmrc nor any other package of the lock;
 *  - afterwards `npm ci` installs the young version from the lock, and a
 *    plain `npm install` keeps it: the fix stays without the flag;
 *  - scripts/agent-sdk-lock.mjs, which writes an agent SDK's pins lock,
 *    follows the same rule: a young pin is refused, and the same flag on
 *    its command line lets that one package through:
 *
 *      node scripts/agent-sdk-lock.mjs <sdk> --min-release-age-exclude=<pkg>
 *
 * Runs the npm OAR_TEST_NPM_CLI names (a path to npm-cli.js), else the npm
 * beside this Node. On npm 11.15 and 11.16, which know no exclude, it checks
 * that the recipe is refused; before 11.15 it is skipped. No network: everything comes from the
 * local registry. Not part of `npm test` (it starts npm several times):
 *
 *   node --test tests/npm-policy/release-age-override.test.mjs
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { firstPackResult, hostlessEnv, npm, npmVersion, run } from "./npm-cli.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DAY_MS = 24 * 60 * 60_000;
const SLOW = { timeout: 10 * 60_000 };
// The first npm that applies all four lines of .npmrc (devEngines).
const POLICY_SINCE = [11, 15, 0];
// The first npm with min-release-age-exclude (npm 11.15 and 11.16 apply the
// age rule but know no way to exempt one package).
const EXCLUDE_SINCE = [11, 17, 0];

const PROBE = "oar-age-probe";
// A dependency the young probe brings and the old one did not.
const NEW_DEP = "oar-age-probe-new-dep";

// Runs scripts/agent-sdk-lock.mjs's generate() for the pins folder "probe"
// and prints what it threw and what npm saw: its arguments, its output, the
// .npmrc of its work folder and the lock it wrote.
const PINS_LOCK_CHILD = `
import fs from "node:fs";
import path from "node:path";
import { generate } from ${JSON.stringify(pathToFileURL(path.join(repoRoot, "scripts", "agent-sdk-lock.mjs")).href)};
import { npmSync } from ${JSON.stringify(pathToFileURL(path.join(repoRoot, "tests", "npm-policy", "npm-cli.mjs")).href)};
const { pinsDir, excludes, env, tmpDir } = JSON.parse(process.argv[1]);
let seen = null;
const spawnSyncImpl = (_npm, args, { cwd }) => {
  const result = npmSync(args, { cwd, env });
  const lockFile = path.join(cwd, "package-lock.json");
  seen = {
    args,
    output: String(result.stdout) + "\\n" + String(result.stderr),
    npmrc: fs.readFileSync(path.join(cwd, ".npmrc")).toString("base64"),
    lock: result.status === 0 && fs.existsSync(lockFile) ? JSON.parse(fs.readFileSync(lockFile, "utf8")) : null,
  };
  return result;
};
let error = null;
try {
  generate("probe", { pinsDir, excludes, spawnSyncImpl, npm: "npm", env, tmpDir, log: () => {} });
} catch (caught) {
  error = String(caught?.message || caught);
}
process.stdout.write(JSON.stringify({ error, seen }));
`;

let root = "";
let registry = null;

function atLeast(version, floor) {
  const parts = version.split(/[.-]/).slice(0, 3).map(Number);
  for (let i = 0; i < 3; i += 1) if (parts[i] !== floor[i]) return parts[i] > floor[i];
  return true;
}

// The made-up packages: name -> version -> { ageDays, dependencies }.
const PACKAGES = {
  [PROBE]: {
    "1.0.0": { ageDays: 60, dependencies: {} },
    "1.0.1": { ageDays: 2, dependencies: { [NEW_DEP]: "^1.0.0" } },
  },
  [NEW_DEP]: {
    "1.0.0": { ageDays: 60, dependencies: {} },
    "1.0.1": { ageDays: 2, dependencies: {} },
  },
};

// Every version packed with npm itself, as a registry would hold it.
async function packAll() {
  const tarballs = new Map();
  for (const [name, versions] of Object.entries(PACKAGES)) {
    for (const [version, { dependencies }] of Object.entries(versions)) {
      const dir = path.join(root, "src", `${name}-${version}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version, license: "MIT", main: "index.js", dependencies }, null, 2));
      fs.writeFileSync(path.join(dir, "index.js"), `module.exports = ${JSON.stringify(`${name}@${version}`)};\n`);
      const out = path.join(root, "tarballs");
      fs.mkdirSync(out, { recursive: true });
      const { stdout } = await npm(["pack", "--json", "--pack-destination", out, "--cache", path.join(root, "npm-cache")], { cwd: dir });
      const packed = firstPackResult(JSON.parse(stdout));
      tarballs.set(`${name}@${version}`, fs.readFileSync(path.join(out, packed.filename)));
    }
  }
  return tarballs;
}

async function startRegistry(tarballs) {
  const now = Date.now();
  const server = http.createServer((req, res) => {
    const wanted = decodeURIComponent(req.url.split("?")[0]).replace(/^\/+/, "");
    const { port } = server.address();
    const tarball = /^([^/]+)\/-\/[^/]+-(\d+\.\d+\.\d+)\.tgz$/.exec(wanted);
    if (tarball && tarballs.has(`${tarball[1]}@${tarball[2]}`)) {
      const body = tarballs.get(`${tarball[1]}@${tarball[2]}`);
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": body.length });
      res.end(body);
      return;
    }
    const versions = PACKAGES[wanted];
    if (!versions) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    const time = {};
    const docs = {};
    let latest = "";
    for (const [version, { ageDays, dependencies }] of Object.entries(versions)) {
      time[version] = new Date(now - ageDays * DAY_MS).toISOString();
      const body = tarballs.get(`${wanted}@${version}`);
      docs[version] = {
        name: wanted, version, license: "MIT", main: "index.js", dependencies,
        _id: `${wanted}@${version}`,
        dist: {
          tarball: `http://127.0.0.1:${port}/${wanted}/-/${wanted}-${version}.tgz`,
          integrity: `sha512-${crypto.createHash("sha512").update(body).digest("base64")}`,
          shasum: crypto.createHash("sha1").update(body).digest("hex"),
        },
      };
      latest = version;
    }
    time.created = time[Object.keys(versions)[0]];
    time.modified = time[latest];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ name: wanted, "dist-tags": { latest }, versions: docs, time }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}/`, close: () => new Promise((resolve) => server.close(resolve)) };
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const installedVersion = (project, name) => readJson(path.join(project, "node_modules", name, "package.json")).version;

before(() => {
  const base = path.resolve(process.env.OAR_PACKED_UPDATE_TMP || os.tmpdir());
  fs.mkdirSync(base, { recursive: true });
  root = fs.mkdtempSync(path.join(base, "oar-release-age-"));
});

after(async () => {
  await registry?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

test("the .npmrc age rule refuses a young version, and the one-command exclude installs it alone", SLOW, async (t) => {
  const version = await npmVersion();
  if (!atLeast(version, POLICY_SINCE)) return t.skip(`npm ${version} does not apply the .npmrc policy (11.15.0 or newer)`);
  t.diagnostic(`npm ${version}`);

  registry ??= await startRegistry(await packAll());
  const project = path.join(root, "project");
  fs.mkdirSync(project, { recursive: true });
  const npmrc = fs.readFileSync(path.join(repoRoot, ".npmrc"));
  fs.writeFileSync(path.join(project, ".npmrc"), npmrc);
  fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "age-probe-project", version: "1.0.0", private: true }, null, 2));
  // The registry comes from the command line: the copied .npmrc stays the
  // repository's, and the user's own config is left out.
  const common = ["--registry", registry.url, "--cache", path.join(root, "npm-cache"), "--userconfig", path.join(root, "no-user-npmrc"), "--no-audit", "--no-fund"];
  const options = { cwd: project };

  // The newest version old enough.
  await npm(["install", "--save-exact", PROBE, ...common], options);
  assert.equal(installedVersion(project, PROBE), "1.0.0");
  assert.equal(readJson(path.join(project, "package.json")).dependencies[PROBE], "1.0.0");

  // The young version, asked for by name, is refused.
  const refused = await npm(["install", "--save-exact", `${PROBE}@1.0.1`, ...common], options).then(() => null, (error) => error);
  assert.ok(refused, "npm installed a version 2 days old under min-release-age=21");
  assert.match(refused.output, /ETARGET|notarget|No matching version/i);
  assert.equal(installedVersion(project, PROBE), "1.0.0");

  // An npm without the exclude fails closed: it ignores the unknown flag
  // and refuses the version as before.
  if (!atLeast(version, EXCLUDE_SINCE)) {
    const closed = await npm(["install", "--save-exact", `${PROBE}@1.0.1`, `--min-release-age-exclude=${PROBE}`, ...common], options).then(() => null, (error) => error);
    assert.ok(closed, `npm ${version} installed the young version with an exclude it does not know`);
    assert.equal(installedVersion(project, PROBE), "1.0.0");
    t.diagnostic(`npm ${version} has no min-release-age-exclude (11.17.0 or newer): the recipe is refused, as documented`);
    return;
  }

  // The recipe: the flag on this one command, for this one package.
  await npm(["install", "--save-exact", `${PROBE}@1.0.1`, `--min-release-age-exclude=${PROBE}`, ...common], options);
  assert.equal(installedVersion(project, PROBE), "1.0.1");
  assert.equal(installedVersion(project, NEW_DEP), "1.0.0", "the package's own new dependency still waits 21 days");
  assert.equal(readJson(path.join(project, "package.json")).dependencies[PROBE], "1.0.1");
  assert.ok(fs.readFileSync(path.join(project, ".npmrc")).equals(npmrc), "the recipe left .npmrc as it was");
  const lock = readJson(path.join(project, "package-lock.json"));
  assert.equal(lock.packages[`node_modules/${PROBE}`].version, "1.0.1");
  assert.equal(lock.packages[`node_modules/${NEW_DEP}`].version, "1.0.0");

  // The lock carries the fix: `npm ci` installs it, a plain `npm install`
  // keeps it, neither needs the flag.
  fs.rmSync(path.join(project, "node_modules"), { recursive: true, force: true });
  await npm(["ci", ...common], options);
  assert.equal(installedVersion(project, PROBE), "1.0.1");
  await npm(["install", ...common], options);
  assert.equal(installedVersion(project, PROBE), "1.0.1");
  assert.equal(readJson(path.join(project, "package-lock.json")).packages[`node_modules/${PROBE}`].version, "1.0.1");

  // Another young version is refused again without the flag.
  const again = await npm(["install", "--save-exact", `${NEW_DEP}@1.0.1`, ...common], options).then(() => null, (error) => error);
  assert.ok(again, "after the recipe the age rule still holds for everything else");
  assert.match(again.output, /ETARGET|notarget|No matching version/i);
});

test("agent-sdk-lock.mjs writes a pins lock under the same rule, and takes the same exclude", SLOW, async (t) => {
  const version = await npmVersion();
  if (!atLeast(version, POLICY_SINCE)) return t.skip(`npm ${version} does not apply the .npmrc policy (11.15.0 or newer)`);
  registry ??= await startRegistry(await packAll());

  const pinsDir = path.join(root, "pins");
  fs.mkdirSync(path.join(pinsDir, "probe"), { recursive: true });
  fs.writeFileSync(path.join(pinsDir, "probe", "pin.json"), JSON.stringify({ name: "oar-probe-pins", version: "0.0.0", private: true, dependencies: { [PROBE]: "1.0.1" } }, null, 2));
  // The registry, cache and user config come from the environment: the
  // work folder's .npmrc is the one the script copies, the repository's.
  const env = { ...hostlessEnv(), npm_config_registry: registry.url, npm_config_cache: path.join(root, "npm-cache"), npm_config_userconfig: path.join(root, "no-user-npmrc") };
  // The script runs npm with spawnSync, so it runs in a child process: in
  // this one it would block the registry that npm is waiting for.
  const lockFor = async (excludes) => {
    const { stdout } = await run(process.execPath, ["--input-type=module", "-e", PINS_LOCK_CHILD, JSON.stringify({ pinsDir, excludes, env, tmpDir: root })], { cwd: root });
    const { error, seen } = JSON.parse(stdout);
    return { error, seen: { ...seen, npmrc: Buffer.from(seen.npmrc, "base64") } };
  };

  const { error: refused, seen: refusedRun } = await lockFor([]);
  assert.match(String(refused), /npm install --package-lock-only failed for probe/, "a pin 2 days old got a lock");
  assert.match(refusedRun.output, /ETARGET|notarget|No matching version/i);
  assert.ok(refusedRun.npmrc.equals(fs.readFileSync(path.join(repoRoot, ".npmrc"))), "npm ran under the repository .npmrc");
  assert.equal(fs.existsSync(path.join(pinsDir, "probe", "pin-lock.json")), false);
  if (!atLeast(version, EXCLUDE_SINCE)) {
    t.diagnostic(`npm ${version} has no min-release-age-exclude: the script itself refuses the flag there (npmVersionProblem)`);
    return;
  }

  // npm resolves the young pin; its new dependency still waits 21 days. The
  // script's own lock check then refuses this lock for its registry alone:
  // a real pin resolves to registry.npmjs.org.
  const { error: accepted, seen } = await lockFor([`--min-release-age-exclude=${PROBE}`]);
  assert.ok(seen.args.includes(`--min-release-age-exclude=${PROBE}`));
  assert.equal(seen.lock?.packages[`node_modules/${PROBE}`]?.version, "1.0.1");
  assert.equal(seen.lock?.packages[`node_modules/${NEW_DEP}`]?.version, "1.0.0");
  assert.match(String(accepted), /resolves to http:\/\/127\.0\.0\.1/);
  assert.doesNotMatch(String(accepted), /failed for probe|the lock holds/);
});
