// The agent SDKs (and koffi on Windows) are installed on demand from the pins
// folders in server/agent-sdks/: an exact manifest (pin.json, package.json
// once installed) and the lockfile `npm ci` installs from (pin-lock.json). A
// git checkout's tests load the same folders from its test SDK folder
// (npm run test:sdks), its relay from the store, so the root package names
// none of them: one place chooses a version, under the same 21-day rule.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PIN_LOCK, PIN_MANIFEST, listPinsFolders, lockProblems } from '../scripts/agent-sdk-lock.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pinsDir = path.join(repoRoot, 'server', 'agent-sdks');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const ENTRIES = { claude: ['entry.mjs'], codex: ['entry.mjs'], cursor: ['entry.mjs', 'entry-sqlite.mjs'], openai: ['entry.mjs'], gemini: ['entry.mjs'], koffi: ['entry.cjs'] };
// The package each folder exists for; the rest are its peers, which npm
// installs beside it.
const MAIN = { claude: '@anthropic-ai/claude-agent-sdk', codex: '@openai/codex', cursor: '@cursor/sdk', openai: 'openai', gemini: '@google/genai', koffi: 'koffi' };

test('the pins folders are claude, codex, cursor, openai, gemini and koffi, each with its entries', () => {
  assert.equal(PIN_MANIFEST, 'pin.json');
  assert.equal(PIN_LOCK, 'pin-lock.json');
  assert.deepEqual(listPinsFolders(pinsDir), Object.keys(ENTRIES).sort());
  for (const [id, entries] of Object.entries(ENTRIES)) {
    for (const file of [PIN_MANIFEST, PIN_LOCK, ...entries]) {
      assert.ok(fs.existsSync(path.join(pinsDir, id, file)), `server/agent-sdks/${id}/${file} is missing`);
    }
    // A package.json here would read as a package of OAR's to a dependency
    // scanner, which then lists the SDKs as OAR's dependencies.
    for (const file of ['package.json', 'package-lock.json']) {
      assert.ok(!fs.existsSync(path.join(pinsDir, id, file)), `server/agent-sdks/${id}/${file} must be named ${file === 'package.json' ? PIN_MANIFEST : PIN_LOCK}`);
    }
  }
});

test('every pin is an exact version, and its lockfile may ship', () => {
  for (const id of listPinsFolders(pinsDir)) {
    const pkg = readJson(path.join(pinsDir, id, PIN_MANIFEST));
    assert.equal(pkg.private, true, `${id}: ${PIN_MANIFEST} is private`);
    for (const field of ['devDependencies', 'optionalDependencies', 'peerDependencies', 'scripts']) {
      assert.equal(pkg[field], undefined, `${id}: ${PIN_MANIFEST} has no ${field}`);
    }
    for (const [name, spec] of Object.entries(pkg.dependencies || {})) {
      assert.match(spec, EXACT_VERSION, `${id}: ${name} is "${spec}", not an exact version`);
    }
    const lock = readJson(path.join(pinsDir, id, PIN_LOCK));
    assert.deepEqual(lockProblems(id, pkg, lock), [], `${id}: run node scripts/agent-sdk-lock.mjs ${id} on Linux`);
  }
});

test('the root package names no package of a pins folder', () => {
  const root = readJson(path.join(repoRoot, 'package.json'));
  const fields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies', 'overrides'];
  for (const id of listPinsFolders(pinsDir)) {
    const pkg = readJson(path.join(pinsDir, id, PIN_MANIFEST));
    assert.ok(pkg.dependencies[MAIN[id]], `${id}: the pins folder pins ${MAIN[id]}`);
    for (const name of Object.keys(pkg.dependencies)) {
      for (const field of fields) {
        const named = Array.isArray(root[field]) ? root[field].includes(name) : Object.hasOwn(root[field] || {}, name);
        // Bump it in server/agent-sdks/<id>/pin.json and run scripts/agent-sdk-lock.mjs (DEVELOPING.md).
        assert.equal(named, false, `${id}: ${name} belongs in server/agent-sdks/${id}/${PIN_MANIFEST}, not in the root package's ${field}`);
      }
    }
  }
});

test('lockProblems finds what must not ship', () => {
  const pkg = { name: 'oar-agent-sdk-claude', dependencies: { a: '1.0.0' } };
  const fetched = (name, version) => ({ version, resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`, integrity: 'sha512-AAAA' });
  const good = {
    name: pkg.name,
    packages: {
      '': { name: pkg.name, dependencies: { a: '1.0.0' } },
      'node_modules/a': fetched('a', '1.0.0'),
      'node_modules/a-linux-x64-musl': { ...fetched('a-linux-x64-musl', '1.0.0'), os: ['linux'], libc: ['musl'] },
      'node_modules/zod': fetched('zod', '4.6.7'),
    },
  };
  assert.deepEqual(lockProblems('claude', pkg, good), []);
  const bad = structuredClone(good);
  bad.packages['node_modules/a'].version = '1.0.1';
  bad.packages['node_modules/a-linux-x64-musl'].libc = undefined;
  bad.packages['node_modules/b/node_modules/zod'] = fetched('zod', '4.3.6');
  bad.packages['node_modules/c'] = { ...fetched('c', '1.0.0'), hasInstallScript: true };
  bad.packages['node_modules/d'] = { ...fetched('d', '1.0.0'), resolved: 'https://mirror.example.com/d/-/d-1.0.0.tgz' };
  bad.packages['node_modules/e'] = { ...fetched('e', '1.0.0'), integrity: 'sha1-AAAA' };
  const problems = lockProblems('claude', pkg, bad).join('\n');
  assert.match(problems, /a: the lock holds 1\.0\.1/);
  assert.match(problems, /no "libc": \["musl"\]/);
  assert.match(problems, /zod 4\.3\.6, below 4\.6\.6/);
  assert.match(problems, /install script: c/);
  assert.match(problems, /node_modules\/d resolves to https:\/\/mirror\.example\.com\//);
  assert.match(problems, /node_modules\/e has no sha512 integrity/);
  // A link entry (a workspace) has neither, and needs neither.
  const linked = structuredClone(good);
  linked.packages['node_modules/w'] = { resolved: 'w', link: true };
  assert.deepEqual(lockProblems('claude', pkg, linked), []);
  // koffi's lock holds exactly koffi with a script.
  const koffiPkg = { name: 'oar-agent-sdk-koffi', dependencies: { koffi: '3.3.4' } };
  const koffiLock = {
    name: koffiPkg.name,
    packages: { '': { name: koffiPkg.name, dependencies: { koffi: '3.3.4' } }, 'node_modules/koffi': { ...fetched('koffi', '3.3.4'), hasInstallScript: true } },
  };
  assert.deepEqual(lockProblems('koffi', koffiPkg, koffiLock), []);
  koffiLock.packages['node_modules/koffi'].hasInstallScript = false;
  assert.match(lockProblems('koffi', koffiPkg, koffiLock).join('\n'), /expected koffi@3\.3\.4/);
});

test('the gemini lock may hold a script only in protobufjs 7.6.6', () => {
  const fetched = (name, version) => ({ version, resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`, integrity: 'sha512-AAAA' });
  const pkg = { name: 'oar-agent-sdk-gemini', dependencies: { '@google/genai': '3.12.0' } };
  const lockWith = (extra) => ({
    name: pkg.name,
    packages: {
      '': { name: pkg.name, dependencies: pkg.dependencies },
      'node_modules/@google/genai': fetched('@google/genai', '3.12.0'),
      'node_modules/protobufjs': { ...fetched('protobufjs', '7.6.6'), hasInstallScript: true },
      ...extra,
    },
  });
  assert.deepEqual(lockProblems('gemini', pkg, lockWith({})), []);
  // A protobufjs bump fails until the new version is checked again.
  const bumped = lockWith({ 'node_modules/protobufjs': { ...fetched('protobufjs', '7.6.7'), hasInstallScript: true } });
  assert.match(lockProblems('gemini', pkg, bumped).join('\n'), /install script: protobufjs@7\.6\.7 \(expected protobufjs@7\.6\.6\)/);
  // Any other package with a script is refused, beside protobufjs or nested.
  const other = lockWith({ 'node_modules/ws/node_modules/esbuild': { ...fetched('esbuild', '0.30.0'), hasInstallScript: true } });
  assert.match(lockProblems('gemini', pkg, other).join('\n'), /install script: esbuild@0\.30\.0, protobufjs@7\.6\.6/);
  // The exception is the gemini folder's: no other folder takes protobufjs.
  const claudePkg = { name: 'oar-agent-sdk-claude', dependencies: { '@google/genai': '3.12.0' } };
  const claudeLock = lockWith({});
  claudeLock.name = claudePkg.name;
  claudeLock.packages[''].name = claudePkg.name;
  assert.match(lockProblems('claude', claudePkg, claudeLock).join('\n'), /install script: protobufjs@7\.6\.6 \(expected none\)/);
  // The shipped gemini lock passes as it is.
  const folder = path.join(pinsDir, 'gemini');
  assert.deepEqual(lockProblems('gemini', readJson(path.join(folder, PIN_MANIFEST)), readJson(path.join(folder, PIN_LOCK))), []);
});
