// pnpm-lock.yaml (lockfileVersion 9.0): a reader, and the npm-shrinkwrap.json
// a release tarball ships, written from it (scripts/pack-release.mjs).
//
// The reader takes the lock's fixed shape only and fails closed on anything
// else: a key it does not list (at the top, in settings, in the importer and
// in each package and snapshot entry) throws, and so does a patched package
// (patchedDependencies, a "(patch_hash=...)" key), whose code is not the
// registry tarball's. Each YAML document of the file (pnpm may write a document of its own
// tool versions before the project's, split by a `---` line) goes through the
// in-house YAML subset reader (shared/pipeline-yaml.mjs); the project's
// document is the one whose importer holds no `configDependencies` or
// `packageManagerDependencies`. One importer (`.`) only.
//
// readPnpmLock(text) answers:
//   { format: 'pnpm-lock', lockfileVersion: '9.0',
//     importer: { dependencies, optionalDependencies, devDependencies }   alias → { id, name, version, specifier }
//     packages: id → { id, name, version, integrity, resolution, dev, optional,
//                      os, cpu, libc, engines, peerDependencies, peerDependenciesMeta,
//                      dependencies, optionalDependencies }                alias → id
//     entries: [{ document, key, name, version, resolution }] }           every `packages` entry of every document
// An id is a snapshot key: name@version, with pnpm's peer suffix "(peer@1.0.0)"
// where peers set it apart. `dev` means no path from the importer's
// dependencies or optionalDependencies reaches it.
//
// pnpmLockProblems(lock) lists what no install from it may hold: an entry
// whose resolution is anything but { integrity: sha512-... } (a tarball URL, a
// git repository, a folder) or a key that is no registry name@version. The
// trust check (npm-trust-check.mjs) reports them; the converter refuses them.
//
// shrinkwrapFromPnpmLock(lock, manifest) writes the shrinkwrap:
//  1. the runtime part only: no dev entry; a runtime entry per platform
//     (os, cpu, libc) is refused, as a shrinkwrap installs every platform's
//     build it lists; integrity only;
//  2. a deterministic hoist: breadth first from the importer, names sorted,
//     every package at the top level unless that name is taken there by
//     another version, then under its dependent;
//  3. `resolved` is the registry.npmjs.org tarball URL of the name and
//     version; better-sqlite3 gets "gypfile": false (npm would run node-gyp
//     for it otherwise, server/npm-install-scripts.test.mjs);
//  4. a self-check: every dependency of the root and of every placed package
//     resolves, by Node's lookup through the node_modules folders, to the
//     name and version the lock's snapshot names; else it throws.
import { parseYamlSubset } from '../shared/pipeline-yaml.mjs';

export const PNPM_LOCK = 'pnpm-lock.yaml';
export const PNPM_LOCK_VERSION = '9.0';
const REGISTRY = 'https://registry.npmjs.org/';
const INTEGRITY = /^sha512-[A-Za-z0-9+/]+={0,2}$/;
const NAME = /^(?:@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*$/i;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const ENV_IMPORTER_KEYS = new Set(['configDependencies', 'packageManagerDependencies']);
const IMPORTER_FIELDS = ['dependencies', 'optionalDependencies', 'devDependencies'];
// The keys pnpm writes into a lockfileVersion 9.0 lock of one project; any
// other key means a shape this reader does not know, so it throws.
const DOCUMENT_KEYS = ['lockfileVersion', 'settings', 'overrides', 'importers', 'packages', 'snapshots'];
const SETTINGS_KEYS = ['autoInstallPeers', 'excludeLinksFromLockfile'];
const IMPORTER_ENTRY_KEYS = ['specifier', 'version'];
const PACKAGE_KEYS = ['resolution', 'engines', 'hasBin', 'peerDependencies', 'peerDependenciesMeta', 'os', 'cpu', 'libc', 'deprecated'];
const SNAPSHOT_KEYS = ['dependencies', 'optionalDependencies', 'transitivePeerDependencies', 'optional'];
const PATCHED = 'a patched package installs other code than its registry tarball, which the shrinkwrap ships; this reader takes no patches';
const MAX_DEPTH = 64;

const fail = (message) => { throw new Error(`${PNPM_LOCK}: ${message}`); };
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The YAML documents of the file, split at `---` lines: [{ text, firstLine }], empty ones left out. */
export function splitDocuments(text) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  const docs = [];
  let start = 0;
  const flush = (end) => {
    const body = lines.slice(start, end);
    if (body.some((line) => line.trim() && !/^\s*#/.test(line))) docs.push({ text: body.join('\n'), firstLine: start + 1 });
  };
  lines.forEach((line, i) => {
    if (/^---\s*$/.test(line)) {
      flush(i);
      start = i + 1;
    }
  });
  flush(lines.length);
  return docs;
}

/** Throws unless every key of `map` is one of `allowed`. */
function onlyKeys(map, allowed, where) {
  const other = Object.keys(map).filter((key) => !allowed.includes(key));
  if (other.length) fail(`${where}: unknown ${other.map((key) => JSON.stringify(key)).join(', ')}; this reader knows ${allowed.join(', ')}`);
}

/**
 * The end of a peer suffix that starts at `from`: groups "(name@version)",
 * each with groups of its own after the version; -1 when it is not one.
 */
function peerSuffixEnd(text, from) {
  let at = from;
  while (text[at] === '(') {
    const close = text.indexOf(')', at);
    const open = text.indexOf('(', at + 1);
    const end = open >= 0 && open < close ? open : close;
    if (end < 0) return -1;
    const key = text.slice(at + 1, end);
    const sep = key.indexOf('@', 1);
    if (sep < 0 || !NAME.test(key.slice(0, sep)) || !VERSION.test(key.slice(sep + 1))) return -1;
    at = peerSuffixEnd(text, end);
    if (at < 0 || text[at] !== ')') return -1;
    at += 1;
  }
  return at;
}

/** A snapshot or package key, name@version with an optional peer suffix: { name, version, peers }, or null. */
export function splitKey(key) {
  const text = String(key);
  const at = text.indexOf('@', 1);
  if (at < 0) return null;
  const name = text.slice(0, at);
  const rest = text.slice(at + 1);
  const paren = rest.indexOf('(');
  const version = paren < 0 ? rest : rest.slice(0, paren);
  const peers = paren < 0 ? '' : rest.slice(paren);
  if (!NAME.test(name) || !VERSION.test(version)) return null;
  if (peers && peerSuffixEnd(peers, 0) !== peers.length) return null;
  return { name, version, peers };
}

/**
 * A dependency as the lock writes it: `alias: 1.0.0`, `alias: 1.0.0(peer@2.0.0)`
 * or an npm alias `alias: real-name@1.0.0`. Answers { id, name, version }.
 */
function dependencyRef(alias, value, where) {
  const text = String(value ?? '');
  if (text.includes('patch_hash=')) fail(`${where}: ${alias} is "${text}": ${PATCHED}`);
  if (!NAME.test(alias)) fail(`${where}: "${alias}" is not a package name`);
  const id = /^\d/.test(text) ? `${alias}@${text}` : text;
  const parts = splitKey(id);
  if (!parts) fail(`${where}: ${alias} is "${text}", not a version from the registry`);
  return { id, name: parts.name, version: parts.version };
}

function dependencyMap(map, where) {
  if (map === undefined) return {};
  if (!isMap(map)) fail(`${where} is not a map`);
  const out = {};
  for (const [alias, value] of Object.entries(map)) out[alias] = dependencyRef(alias, value, where).id;
  return out;
}

function parseDocument({ text, firstLine }) {
  let value;
  try {
    ({ value } = parseYamlSubset(text, { firstLine }));
  } catch (error) {
    fail(`${error.message}${error.line ? ` (line ${error.line})` : ''}`);
  }
  if (!isMap(value)) fail(`the document at line ${firstLine} is not a map`);
  if (value.patchedDependencies !== undefined) fail(`patchedDependencies at line ${firstLine}: ${PATCHED}`);
  onlyKeys(value, DOCUMENT_KEYS, `the document at line ${firstLine}`);
  if (value.lockfileVersion !== PNPM_LOCK_VERSION) {
    fail(`lockfileVersion ${JSON.stringify(value.lockfileVersion)}, this reader reads '${PNPM_LOCK_VERSION}' only`);
  }
  for (const field of ['settings', 'overrides', 'importers', 'packages', 'snapshots']) {
    if (value[field] !== undefined && !isMap(value[field])) fail(`"${field}" at line ${firstLine} is not a map`);
  }
  if (value.settings) onlyKeys(value.settings, SETTINGS_KEYS, 'settings');
  for (const [name, version] of Object.entries(value.overrides || {})) {
    if (typeof version !== 'string') fail(`overrides.${name} is not a version`);
  }
  for (const field of ['packages', 'snapshots']) {
    for (const [key, entry] of Object.entries(value[field] || {})) {
      if (key.includes('patch_hash=') || entry?.patched !== undefined) fail(`${field}["${key}"]: ${PATCHED}`);
      if (entry === null && field === 'snapshots') continue;
      if (!isMap(entry)) fail(`${field}["${key}"] is not a map`);
      // name and version: what pnpm writes on a git or tarball entry, which
      // pnpmLockProblems then reports; a registry entry has them in its key.
      const allowed = field === 'snapshots' ? SNAPSHOT_KEYS : splitKey(key) ? PACKAGE_KEYS : [...PACKAGE_KEYS, 'name', 'version'];
      onlyKeys(entry, allowed, `${field}["${key}"]`);
    }
  }
  return value;
}

const isEnvDocument = (doc) => Object.values(doc.importers || {})
  .every((importer) => isMap(importer) && Object.keys(importer).every((key) => ENV_IMPORTER_KEYS.has(key)))
  && Object.keys(doc.importers || {}).length > 0;

/** Reads pnpm-lock.yaml text; throws on a shape it does not know. */
export function readPnpmLock(text) {
  const docs = splitDocuments(text).map(parseDocument);
  const envDocs = docs.filter(isEnvDocument);
  const mainDocs = docs.filter((doc) => !isEnvDocument(doc));
  if (mainDocs.length !== 1 || envDocs.length > 1) {
    fail(`${docs.length} documents: expected the project's document, and at most one of pnpm's own tool versions`);
  }
  const [main] = mainDocs;
  for (const doc of envDocs) {
    for (const [field, map] of Object.entries(doc.importers['.'] || {})) {
      if (!isMap(map)) fail(`importers["."].${field} is not a map`);
      for (const [alias, entry] of Object.entries(map)) {
        if (!isMap(entry)) fail(`importers["."].${field}.${alias} is not a { specifier, version } map`);
        onlyKeys(entry, IMPORTER_ENTRY_KEYS, `importers["."].${field}.${alias}`);
      }
    }
  }
  const importerKeys = Object.keys(main.importers || {});
  if (importerKeys.length !== 1 || importerKeys[0] !== '.') fail(`importers ${JSON.stringify(importerKeys)}: one importer "." only`);
  const rawImporter = main.importers['.'];
  if (!isMap(rawImporter)) fail('importer "." is not a map');
  onlyKeys(rawImporter, IMPORTER_FIELDS, 'importers["."]');
  const importer = {};
  for (const field of IMPORTER_FIELDS) {
    importer[field] = {};
    const map = rawImporter[field];
    if (map === undefined) continue;
    if (!isMap(map)) fail(`importers["."].${field} is not a map`);
    for (const [alias, entry] of Object.entries(map)) {
      if (!isMap(entry)) fail(`importers["."].${field}.${alias} is not a { specifier, version } map`);
      onlyKeys(entry, IMPORTER_ENTRY_KEYS, `importers["."].${field}.${alias}`);
      const ref = dependencyRef(alias, entry.version, `importers["."].${field}`);
      importer[field][alias] = { ...ref, specifier: entry.specifier };
    }
  }

  const entries = [];
  docs.forEach((doc, index) => {
    for (const [key, entry] of Object.entries(doc.packages || {})) {
      const parts = splitKey(key);
      entries.push({
        document: doc === main ? 'project' : `document ${index + 1}`,
        key,
        name: parts?.name,
        version: parts && !parts.peers ? parts.version : undefined,
        resolution: entry.resolution,
      });
    }
  });

  const packages = {};
  for (const [id, snapshot] of Object.entries(main.snapshots || {})) {
    const parts = splitKey(id);
    if (!parts) fail(`snapshot "${id}" is not name@version`);
    const meta = main.packages?.[`${parts.name}@${parts.version}`];
    if (!isMap(meta)) fail(`snapshot "${id}" has no packages entry ${parts.name}@${parts.version}`);
    const resolution = isMap(meta.resolution) ? meta.resolution : undefined;
    packages[id] = {
      id,
      name: parts.name,
      version: parts.version,
      integrity: typeof resolution?.integrity === 'string' ? resolution.integrity : undefined,
      resolution: meta.resolution,
      dev: true,
      optional: snapshot?.optional === true,
      os: meta.os, cpu: meta.cpu, libc: meta.libc,
      engines: meta.engines,
      peerDependencies: meta.peerDependencies,
      peerDependenciesMeta: meta.peerDependenciesMeta,
      dependencies: dependencyMap(snapshot?.dependencies, `snapshots["${id}"].dependencies`),
      optionalDependencies: dependencyMap(snapshot?.optionalDependencies, `snapshots["${id}"].optionalDependencies`),
    };
  }
  const known = (id, from) => {
    if (!packages[id]) fail(`${from} names ${id}, which has no snapshot`);
  };
  // Every referenced snapshot exists; dev is cleared along the runtime paths.
  for (const field of IMPORTER_FIELDS) for (const { id } of Object.values(importer[field])) known(id, `importers["."].${field}`);
  for (const pkg of Object.values(packages)) {
    for (const id of [...Object.values(pkg.dependencies), ...Object.values(pkg.optionalDependencies)]) known(id, `snapshot ${pkg.id}`);
  }
  const queue = [...Object.values(importer.dependencies), ...Object.values(importer.optionalDependencies)].map((ref) => ref.id);
  while (queue.length) {
    const pkg = packages[queue.shift()];
    if (!pkg.dev) continue;
    pkg.dev = false;
    queue.push(...Object.values(pkg.dependencies), ...Object.values(pkg.optionalDependencies));
  }
  return { format: 'pnpm-lock', lockfileVersion: PNPM_LOCK_VERSION, importer, packages, entries };
}

export const isPnpmLock = (lock) => lock?.format === 'pnpm-lock';

/** Why a resolution is not { integrity: sha512-... } alone, or null. */
export function resolutionProblem(resolution) {
  if (!isMap(resolution)) return 'has no resolution';
  const other = Object.keys(resolution).filter((key) => key !== 'integrity');
  if (resolution.type === 'git' || resolution.repo) return `resolves to a git repository (${resolution.repo || 'no repo'}), not ${REGISTRY}`;
  if (resolution.type === 'directory' || resolution.directory) return `resolves to a folder (${resolution.directory || 'no path'}), not ${REGISTRY}`;
  if (resolution.tarball) return `resolves to a tarball (${resolution.tarball}), not ${REGISTRY}`;
  if (other.length) return `has a resolution with ${other.join(', ')}, not an integrity alone`;
  if (!INTEGRITY.test(String(resolution.integrity || ''))) return 'has no sha512 integrity';
  return null;
}

/** [{ key, problem }] for every `packages` entry of every document no install may take. */
export function pnpmLockProblems(lock) {
  const problems = [];
  for (const entry of lock.entries) {
    const where = entry.document === 'project' ? entry.key : `${entry.key} (${entry.document})`;
    if (!entry.name || !entry.version) problems.push({ key: where, problem: 'is not a registry name@version' });
    const problem = resolutionProblem(entry.resolution);
    if (problem) problems.push({ key: where, problem });
  }
  return problems;
}

/** The registry tarball URL of a name and version. */
export function registryTarball(name, version) {
  return `${REGISTRY}${name}/-/${name.slice(name.lastIndexOf('/') + 1)}-${version}.tgz`;
}

const parentOf = (place) => {
  const cut = place.lastIndexOf('/node_modules/');
  return cut < 0 ? '' : place.slice(0, cut);
};

/** Where Node's lookup from the folder `from` ('' the root) finds `alias` among the placed paths, or null. */
export function lookup(placed, from, alias) {
  for (let dir = from; ; dir = parentOf(dir)) {
    const candidate = dir ? `${dir}/node_modules/${alias}` : `node_modules/${alias}`;
    if (placed.has(candidate)) return candidate;
    if (!dir) return null;
  }
}

const sortedDeps = (pkg) => [...Object.entries(pkg.dependencies), ...Object.entries(pkg.optionalDependencies)]
  .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/**
 * The runtime packages placed in an npm tree: path → the snapshot ids it
 * stands for (several when snapshots differ only in their peer suffix and
 * resolve alike there; the self-check holds that).
 */
export function placeRuntimeTree(lock) {
  const placed = new Map();
  const queue = [];
  const roots = [...Object.entries(lock.importer.dependencies), ...Object.entries(lock.importer.optionalDependencies)]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [alias, ref] of roots) {
    placed.set(`node_modules/${alias}`, new Set([ref.id]));
    queue.push([`node_modules/${alias}`, ref.id]);
  }
  const done = new Set();
  while (queue.length) {
    const [place, id] = queue.shift();
    if (done.has(`${place}\0${id}`)) continue;
    done.add(`${place}\0${id}`);
    if (place.split('/node_modules/').length > MAX_DEPTH) fail(`${place} nests deeper than ${MAX_DEPTH} levels`);
    for (const [alias, depId] of sortedDeps(lock.packages[id])) {
      const dep = lock.packages[depId];
      const found = lookup(placed, place, alias);
      if (found) {
        const there = lock.packages[[...placed.get(found)][0]];
        if (there.name === dep.name && there.version === dep.version) {
          placed.get(found).add(depId);
          queue.push([found, depId]);
          continue;
        }
      }
      const target = found ? `${place}/node_modules/${alias}` : `node_modules/${alias}`;
      placed.set(target, new Set([depId]));
      queue.push([target, depId]);
    }
  }
  return placed;
}

/**
 * The self-check: throws unless every placed entry is its snapshots' name and
 * version, every runtime snapshot is placed, and every dependency of the root
 * and of every snapshot at its place resolves by Node's lookup to an entry of
 * the name and version the lock names.
 */
export function assertShrinkwrapResolves({ packages, placements, lock }) {
  const problems = [];
  const placedPaths = new Set(Object.keys(packages).filter(Boolean));
  const nameOf = (place) => packages[place].name || place.slice(place.lastIndexOf('node_modules/') + 'node_modules/'.length);
  const expect = (from, alias, depId, who) => {
    const dep = lock.packages[depId];
    const found = lookup(placedPaths, from, alias);
    if (!found) problems.push(`${who}: ${alias} resolves to nothing, the lock names ${dep.name}@${dep.version}`);
    else if (nameOf(found) !== dep.name || packages[found].version !== dep.version) {
      problems.push(`${who}: ${alias} resolves to ${found} (${nameOf(found)}@${packages[found].version}), the lock names ${dep.name}@${dep.version}`);
    }
  };
  for (const field of ['dependencies', 'optionalDependencies']) {
    for (const [alias, ref] of Object.entries(lock.importer[field])) expect('', alias, ref.id, 'the root');
  }
  const covered = new Set();
  for (const place of placedPaths) {
    const ids = placements.get(place);
    if (!ids) {
      problems.push(`${place} is no placed runtime package`);
      continue;
    }
    for (const id of ids) {
      covered.add(id);
      const pkg = lock.packages[id];
      if (nameOf(place) !== pkg.name || packages[place].version !== pkg.version) {
        problems.push(`${place} is ${nameOf(place)}@${packages[place].version}, its snapshot ${id}`);
      }
      for (const [alias, depId] of sortedDeps(pkg)) expect(place, alias, depId, `${place} (${id})`);
    }
  }
  for (const pkg of Object.values(lock.packages)) {
    if (!pkg.dev && !covered.has(pkg.id)) problems.push(`runtime snapshot ${pkg.id} is placed nowhere`);
  }
  if (problems.length) throw new Error(`the shrinkwrap written from ${PNPM_LOCK} does not resolve as the lock does:\n${problems.join('\n')}`);
}

/**
 * The shipped npm-shrinkwrap.json of a pnpm lock and its package.json
 * (`manifest`). Throws when the runtime part cannot ship or the tree does
 * not resolve as the lock does.
 */
export function shrinkwrapFromPnpmLock(lock, manifest) {
  if (!isPnpmLock(lock)) throw new Error('not a pnpm lock read by readPnpmLock()');
  const problems = pnpmLockProblems(lock).map(({ key, problem }) => `${key} ${problem}`);
  for (const field of ['dependencies', 'optionalDependencies']) {
    const pinned = manifest[field] || {};
    const locked = lock.importer[field];
    for (const name of new Set([...Object.keys(pinned), ...Object.keys(locked)])) {
      if (pinned[name] !== locked[name]?.specifier) {
        problems.push(`${field}.${name}: package.json says ${pinned[name] ?? 'nothing'}, the lock ${locked[name]?.specifier ?? 'nothing'}`);
      }
    }
  }
  const runtime = Object.values(lock.packages).filter((pkg) => !pkg.dev);
  for (const pkg of runtime) {
    if (pkg.os || pkg.cpu || pkg.libc) problems.push(`${pkg.id} is a per-platform build`);
  }
  if (problems.length) throw new Error(`the ${PNPM_LOCK} runtime part cannot ship:\n${problems.join('\n')}`);

  const placements = placeRuntimeTree(lock);
  const root = { name: manifest.name, version: manifest.version };
  for (const field of ['license', 'dependencies', 'optionalDependencies', 'bin', 'engines']) {
    if (manifest[field] !== undefined) root[field] = manifest[field];
  }
  const packages = { '': root };
  for (const place of [...placements.keys()].sort()) {
    const pkg = lock.packages[[...placements.get(place)][0]];
    const alias = place.slice(place.lastIndexOf('node_modules/') + 'node_modules/'.length);
    const entry = {};
    if (alias !== pkg.name) entry.name = pkg.name;
    Object.assign(entry, { version: pkg.version, resolved: registryTarball(pkg.name, pkg.version), integrity: pkg.integrity });
    if (pkg.name === 'better-sqlite3') entry.gypfile = false;
    for (const field of ['dependencies', 'optionalDependencies']) {
      const specs = {};
      for (const [depAlias, depId] of Object.entries(pkg[field]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        if (pkg.peerDependencies?.[depAlias] !== undefined) continue;
        const dep = lock.packages[depId];
        specs[depAlias] = depAlias === dep.name ? dep.version : `npm:${dep.name}@${dep.version}`;
      }
      if (Object.keys(specs).length) entry[field] = specs;
    }
    for (const field of ['engines', 'peerDependencies', 'peerDependenciesMeta']) if (pkg[field] !== undefined) entry[field] = pkg[field];
    if ([...placements.get(place)].every((id) => lock.packages[id].optional)) entry.optional = true;
    packages[place] = entry;
  }
  assertShrinkwrapResolves({ packages, placements, lock });
  return { name: manifest.name, version: manifest.version, lockfileVersion: 3, requires: true, packages };
}
