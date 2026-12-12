// The npm the npm-policy tests run: the npm-cli.js OAR_TEST_NPM_CLI names
// (to run them on npm 11 and on npm 12 without touching the machine's own
// npm), else the npm beside this Node. Nothing of the host's relay or of a
// parent `npm run` reaches it, except proxies and certificates.
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const HOST_ENV = /^(COPILOT_|OAR_|CLAUDE|GROK_|CURSOR_|DEEPSEEK|ANTHROPIC|npm_)/i;
const KEPT_NPM_ENV = /^npm_config_(proxy|https_proxy|http_proxy|noproxy|no_proxy|cafile|strict_ssl)$/i;
export function hostlessEnv(base = process.env) {
  return Object.fromEntries(Object.entries(base).filter(([key]) => !HOST_ENV.test(key) || KEPT_NPM_ENV.test(key)));
}

export function run(command, args, { cwd, env = hostlessEnv(), timeoutMs = 10 * 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd, env, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        error.message = `${command} ${args.join(" ")} failed: ${error.message}\n--- stdout ---\n${String(stdout).slice(-4000)}\n--- stderr ---\n${String(stderr).slice(-4000)}`;
        error.output = `${stdout}\n${stderr}`;
        reject(error);
      } else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

// host-platform: npm is a .cmd on Windows, which execFile cannot start
// without a shell; npm-cli.js runs as a script on every platform instead.
function npmCli() {
  if (process.env.OAR_TEST_NPM_CLI) return path.resolve(process.env.OAR_TEST_NPM_CLI);
  const beside = process.platform === "win32" // host-platform: the npm installed with this Node
    ? path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")
    : path.join(path.dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  return fs.existsSync(beside) ? beside : null;
}

export function npm(args, options) {
  const cli = npmCli();
  if (cli) return run(process.execPath, [cli, ...args], options);
  if (process.platform === "win32") return run(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "npm", ...args], options); // host-platform: see npmCli
  return run("npm", args, options);
}

// The same npm, run synchronously (a script that takes a spawnSync, such as
// scripts/agent-sdk-lock.mjs): spawnSync's result, output captured.
export function npmSync(args, { cwd, env = hostlessEnv(), timeoutMs = 10 * 60_000 } = {}) {
  const options = { cwd, env, timeout: timeoutMs, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true };
  const cli = npmCli();
  if (cli) return spawnSync(process.execPath, [cli, ...args], options);
  if (process.platform === "win32") return spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "npm", ...args], options); // host-platform: see npmCli
  return spawnSync("npm", args, options);
}

// What `npm pack --json` printed for the (only) package packed: npm 11
// prints an array, npm 12 an object keyed by package name.
export function firstPackResult(parsed) {
  return Array.isArray(parsed) ? parsed[0] : Object.values(parsed || {})[0];
}

export async function npmVersion() {
  const { stdout } = await npm(["--version"], { cwd: process.cwd() });
  return stdout.trim();
}

// host-platform: Windows' own tar (bsdtar); a Git for Windows tar earlier
// in PATH reads "R:\..." as a remote host.
export const TAR = process.platform === "win32" // host-platform: the packed install runs on this host
  ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe")
  : "tar";
