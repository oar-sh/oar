'use strict';

// What a stdio MCP server's package is (plan §3.3), without installing
// anything: the spec { source: 'npm', name, version } with an exact
// version, its folder, its bin, and what npm says of it. The registry and
// the package store (mcp-package-store.mjs) share it.

import path from 'node:path';

export const MCP_PACKAGES_DIR = 'mcp-packages';
export const MCP_PACKAGE_STATES = Object.freeze({ unchecked: 'unchecked', confirmed: 'confirmed' });
export const MCP_PACKAGE_INSTALL_TIMEOUT_MS = 10 * 60_000;
export const MCP_PACKAGE_NOTE_MAX = 4_000;

const NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const VERSION_PATTERN = /^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[0-9A-Za-z.-]{1,64})?(?:\+[0-9A-Za-z.-]{1,64})?$/;
const INTEGRITY_PATTERN = /^sha(?:256|384|512)-[A-Za-z0-9+/]{40,120}={0,2}$/;
// The scripts npm would run at install; OAR skips them, and says which.
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare'];

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export class McpPackageError extends Error {
  constructor(code, message, status = 400, details = {}) {
    super(message);
    this.name = 'McpPackageError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export const MCP_PACKAGE_ERRORS = Object.freeze({
  invalid: 'MCP_PACKAGE_INVALID',
  failed: 'MCP_PACKAGE_INSTALL_FAILED',
  notInstalled: 'MCP_PACKAGE_NOT_INSTALLED',
  notConfirmed: 'MCP_PACKAGE_NOT_CONFIRMED',
  changed: 'MCP_PACKAGE_CHANGED',
});

/** { source, name, version } as stored, or McpPackageError. */
export function checkMcpPackageSpec(input) {
  if (!isMap(input)) throw new McpPackageError(MCP_PACKAGE_ERRORS.invalid, 'A package is { source: "npm", name, version }.', 400, { field: 'package' });
  const source = input.source ?? 'npm';
  if (source !== 'npm') throw new McpPackageError(MCP_PACKAGE_ERRORS.invalid, 'A package comes from npm.', 400, { field: 'package' });
  const name = input.name;
  if (typeof name !== 'string' || name.length > 214 || !NAME_PATTERN.test(name)) {
    throw new McpPackageError(MCP_PACKAGE_ERRORS.invalid, 'Enter an npm package name, e.g. example-mcp or @example/mcp.', 400, { field: 'package' });
  }
  const version = input.version;
  if (typeof version !== 'string' || !VERSION_PATTERN.test(version)) {
    throw new McpPackageError(MCP_PACKAGE_ERRORS.invalid, 'Enter an exact version, e.g. 1.2.3: a range would fetch another one some day.', 400, { field: 'package' });
  }
  return { source, name, version };
}

/** The same package (source, name, version), whatever its state. */
export const samePackage = (left, right) => !!left && !!right
  && left.source === right.source && left.name === right.name && left.version === right.version;

/** Where a package lives: <dataDir>/mcp-packages/<name with + for />@<version>. */
export function mcpPackageDir(dataDir, spec) {
  return path.join(dataDir, MCP_PACKAGES_DIR, `${spec.name.replace('/', '+')}@${spec.version}`);
}

/** The bin a package runs: the one named like the package, else the only one. Relative to its folder. */
export function packageBinOf(manifest, name) {
  const bin = manifest?.bin;
  if (typeof bin === 'string') return bin;
  if (!isMap(bin)) return null;
  const entries = Object.entries(bin).filter(([, file]) => typeof file === 'string');
  const short = name.split('/').pop();
  const named = entries.find(([key]) => key === short || key === name);
  if (named) return named[1];
  return entries.length === 1 ? entries[0][1] : null;
}

export function textOf(value, max = 300) {
  if (typeof value !== 'string') return null;
  const line = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return line ? line.slice(0, max) : null;
}

export function repositoryOf(manifest) {
  const repo = manifest?.repository;
  const url = textOf(typeof repo === 'string' ? repo : repo?.url, 500);
  if (!url) return null;
  // A link Settings can open: https only.
  const cleaned = url.replace(/^git\+/, '').replace(/^git:\/\//, 'https://').replace(/\.git$/, '');
  return /^https:\/\/[^\s"'<>]+$/.test(cleaned) ? cleaned : null;
}

/** What npm says of a package version (npm view --json), as the record keeps it. */
export function describeNpmView(view) {
  const data = Array.isArray(view) ? view[view.length - 1] : view;
  if (!isMap(data)) return null;
  const integrity = typeof data.dist?.integrity === 'string' && INTEGRITY_PATTERN.test(data.dist.integrity) ? data.dist.integrity : null;
  const scripts = isMap(data.scripts) ? INSTALL_SCRIPTS.filter((key) => typeof data.scripts[key] === 'string') : [];
  return {
    integrity,
    publisher: textOf(data._npmUser?.name ?? (typeof data._npmUser === 'string' ? data._npmUser.replace(/\s*<.*$/, '') : null), 100),
    repository: repositoryOf(data),
    skippedScripts: scripts.map((key) => ({ name: key, command: textOf(data.scripts[key], 300) })),
  };
}
