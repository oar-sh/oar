'use strict';

// The packages of stdio MCP servers (plan §3.3). A server names a package
// as { source: 'npm', name, version } with an exact version. OAR installs it
// once into <dataDir>/mcp-packages/<name>@<version>/, with npm's install
// scripts off and nothing global, records what npm says about it (its
// integrity hash, the publisher, the repository, the install scripts it
// skipped) and runs its bin with this Node. Nothing is fetched when the
// server runs.
//
// A package installed is `unchecked` until the person confirms it, having
// seen that record; a server whose package is not confirmed is not switched
// on. Another version is another package: unchecked again.
//
// The install runs in its own folder with its own npmrc (scripts off), so
// it never touches OAR's own node_modules or lockfile. npm is never asked to
// run anything (no exec, no npx). The tree is kept only when the package's
// integrity is the one npm lists and every package in it came as a tarball
// of the configured registry (its https origin, under its path): a git, file,
// link or other remote dependency, or a tarball of another host, is refused.

import { spawn as nodeSpawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { agentSdkNpmEnv } from './agent-sdk-store.mjs';
import { npmSpawnSpec, resolveNpmInvocation } from './oar-cli-helpers.mjs';
import {
  MCP_PACKAGE_ERRORS, MCP_PACKAGE_INSTALL_TIMEOUT_MS, MCP_PACKAGE_STATES, McpPackageError,
  checkMcpPackageSpec, describeNpmView, mcpPackageDir, packageBinOf, repositoryOf, textOf,
} from './mcp-package-spec.mjs';

export * from './mcp-package-spec.mjs';

const OUTPUT_MAX = 64 * 1024;
// The install folder's own npm config: nothing runs, nothing else is written.
export const MCP_PACKAGE_NPMRC = [
  'ignore-scripts=true', 'audit=false', 'fund=false', 'update-notifier=false', 'save-exact=true', 'package-lock=true', 'bin-links=false',
  // No dependency from a git repository or another remote URL: registry packages only.
  'allow-remote=none', 'allow-git=none', '',
].join('\n');
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The registry URL npm is configured with, as a URL with a path ending in '/', or null. */
export function registryBase(text) {
  let url;
  try { url = new URL(String(text || '').trim()); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
  if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`;
  return url;
}

/** Whether `resolved` is an https tarball of the registry `registry` (registryBase): its origin, under its path. */
export function fromRegistry(resolved, registry) {
  if (!registry || typeof resolved !== 'string' || /\s/.test(resolved)) return false;
  let url;
  try { url = new URL(resolved); } catch { return false; }
  return url.protocol === 'https:' && url.origin === registry.origin && !url.username && !url.password
    && url.pathname.startsWith(registry.pathname) && /\.tgz$/i.test(url.pathname);
}

/**
 * The first package of an installed tree (node_modules/.package-lock.json)
 * that did not come as a tarball of the configured registry (`registry`:
 * registryBase), checked by its integrity, or null.
 */
export function foreignPackage(lock, registry) {
  const packages = isMap(lock?.packages) ? lock.packages : {};
  for (const [where, entry] of Object.entries(packages)) {
    if (where === '' || !isMap(entry) || entry.inBundle === true) continue;
    if (entry.link === true || !fromRegistry(entry.resolved, registry) || typeof entry.integrity !== 'string') {
      return where.replace(/^(?:.*\/)?node_modules\//, '') || where;
    }
  }
  return null;
}

/** The real path of `bin` when it is a file inside the package folder `root` (links followed), else null. */
export function insidePackage(root, bin) {
  let realRoot;
  let file;
  try {
    realRoot = fs.realpathSync(root);
    file = fs.realpathSync(path.resolve(root, String(bin)));
  } catch {
    return null;
  }
  if (!file.startsWith(`${realRoot}${path.sep}`)) return null;
  try { return fs.statSync(file).isFile() ? file : null; } catch { return null; }
}

/**
 * @param {object} options
 * @param {string} options.dataDir
 * @param {Function} [options.spawnImpl]
 * @param {Function} [options.npmInvocation]  () => { command, prefixArgs, env }
 */
export function createMcpPackageStore({
  dataDir,
  spawnImpl = nodeSpawn,
  env = process.env,
  platform = process.platform,
  npmInvocation = () => resolveNpmInvocation({ env: agentSdkNpmEnv(env), platform }),
  timeoutMs = MCP_PACKAGE_INSTALL_TIMEOUT_MS,
  now = () => new Date(),
  logger = console,
} = {}) {
  const running = new Map();

  function npm(args, cwd) {
    const invocation = npmInvocation();
    const { prefixArgs = [], env: childEnv } = invocation;
    // Windows: node.exe with npm-cli.js as its first arg, no shell (a batch npm only, quoted).
    const spec = npmSpawnSpec(invocation, [...prefixArgs, ...args], { platform });
    return new Promise((resolve) => {
      let out = '';
      let err = '';
      let settled = false;
      const finish = (result) => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
      let child;
      try {
        child = spawnImpl(spec.command, spec.args, { cwd, env: { ...childEnv, npm_config_ignore_scripts: 'true' }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], shell: spec.shell });
      } catch (error) {
        finish({ code: -1, out: '', err: String(error?.code || error?.name || 'spawn failed') });
        return;
      }
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} finish({ code: -1, out, err: `${err}\ntimed out` }); }, timeoutMs);
      timer.unref?.();
      child.stdout?.on('data', (chunk) => { if (out.length < OUTPUT_MAX) out += chunk; });
      child.stderr?.on('data', (chunk) => { if (err.length < OUTPUT_MAX) err += chunk; });
      child.on('error', (error) => finish({ code: -1, out, err: String(error?.code || error?.name || 'error') }));
      child.on('close', (code) => finish({ code, out, err }));
    });
  }

  const failed = (spec, what, err) => {
    const line = String(err || '').split(/\r?\n/).map((text) => text.trim()).filter(Boolean).find((text) => /\b(ERR!|error)\b/i.test(text)) || '';
    return new McpPackageError(MCP_PACKAGE_ERRORS.failed, `npm could not ${what} ${spec.name}@${spec.version}${line ? `: ${textOf(line, 200)}` : ''}.`, 502, { field: 'package' });
  };

  async function installNow(spec) {
    const target = mcpPackageDir(dataDir, spec);
    const viewed = await npm(['view', `${spec.name}@${spec.version}`, '--json'], dataDir);
    let described = null;
    try { described = viewed.code === 0 ? describeNpmView(JSON.parse(viewed.out)) : null; } catch {}
    if (!described) throw failed(spec, 'find', viewed.err);
    if (!described.integrity) throw failed(spec, 'find the integrity of', '');

    const partial = `${target}.partial-${crypto.randomBytes(4).toString('hex')}`;
    fs.mkdirSync(partial, { recursive: true });
    try {
      fs.writeFileSync(path.join(partial, 'package.json'), `${JSON.stringify({ name: 'oar-mcp-package', private: true }, null, 2)}\n`);
      fs.writeFileSync(path.join(partial, '.npmrc'), MCP_PACKAGE_NPMRC);
      // The registry npm installs from here: every tarball in the tree must come from it.
      const configured = await npm(['config', 'get', 'registry'], partial);
      const registry = configured.code === 0 ? registryBase(configured.out) : null;
      if (!registry) throw failed(spec, 'read the registry for', configured.err || 'the registry is not an https URL');
      const installed = await npm([
        'install', `${spec.name}@${spec.version}`, '--prefix', partial,
        '--ignore-scripts', '--save-exact', '--omit=dev', '--no-audit', '--no-fund', '--no-update-notifier',
      ], partial);
      if (installed.code !== 0) throw failed(spec, 'install', installed.err);
      const lock = JSON.parse(fs.readFileSync(path.join(partial, 'node_modules', '.package-lock.json'), 'utf8'));
      const entry = lock?.packages?.[`node_modules/${spec.name}`];
      if (entry?.version !== spec.version) throw failed(spec, 'install', 'another version was installed');
      if (entry?.integrity !== described.integrity) {
        throw new McpPackageError(MCP_PACKAGE_ERRORS.changed, `${spec.name}@${spec.version} arrived with another integrity than npm lists; it was not kept.`, 502, { field: 'package' });
      }
      const foreign = foreignPackage(lock, registry);
      if (foreign) {
        throw new McpPackageError(MCP_PACKAGE_ERRORS.failed, `${spec.name}@${spec.version} needs ${textOf(foreign, 120)} from outside the configured npm registry (${registry.host}); OAR installs registry packages only.`, 400, { field: 'package' });
      }
      const manifest = JSON.parse(fs.readFileSync(path.join(partial, 'node_modules', spec.name, 'package.json'), 'utf8'));
      const bin = packageBinOf(manifest, spec.name);
      if (!bin || !insidePackage(path.join(partial, 'node_modules', spec.name), bin)) {
        throw new McpPackageError(MCP_PACKAGE_ERRORS.failed, `${spec.name}@${spec.version} has no program to run (no bin inside the package).`, 400, { field: 'package' });
      }
      fs.rmSync(target, { recursive: true, force: true });
      fs.renameSync(partial, target);
      return {
        ...spec,
        state: MCP_PACKAGE_STATES.unchecked,
        integrity: described.integrity,
        publisher: described.publisher,
        repository: described.repository ?? repositoryOf(manifest),
        skippedScripts: described.skippedScripts,
        bin: path.posix.normalize(String(bin).replace(/\\/g, '/')),
        installedAt: now().toISOString(),
        checkNote: null,
      };
    } finally {
      fs.rmSync(partial, { recursive: true, force: true });
    }
  }

  return {
    /** Installs `spec` (one install per package at a time); resolves its record, state unchecked. */
    install(input) {
      const spec = checkMcpPackageSpec(input);
      const key = `${spec.name}@${spec.version}`;
      if (!running.has(key)) {
        running.set(key, installNow(spec).finally(() => running.delete(key)));
      }
      return running.get(key).catch((error) => {
        if (!(error instanceof McpPackageError)) logger.warn?.(`[mcp-packages] install of ${key} failed: ${String(error?.code || error?.name || 'error')}`);
        throw error instanceof McpPackageError ? error : failed(spec, 'install', '');
      });
    },

    /**
     * The absolute path of the bin a recorded package runs, or null when it
     * is not installed as recorded (folder or bin gone, or outside its folder).
     */
    binPath(record) {
      if (!isMap(record) || typeof record.bin !== 'string') return null;
      let spec;
      try { spec = checkMcpPackageSpec(record); } catch { return null; }
      return insidePackage(path.join(mcpPackageDir(dataDir, spec), 'node_modules', spec.name), record.bin);
    },

    dir: (spec) => mcpPackageDir(dataDir, checkMcpPackageSpec(spec)),
  };
}
