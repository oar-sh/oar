// What the gemini-plan worker's source may not do (plan §0): no file access
// (agy's data dir is agy's alone), no Grok rows, no agy argument or env of
// its own, and no way to start agy but the host's launch.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SEAM = 'agy-host-interface.mjs';
const AGENT = 'gemini-plan-agent.mjs';
const runtimeFiles = fs.readdirSync(__dirname)
  .filter((name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs') && !name.endsWith('-test-harness.mjs'));
const read = (name) => fs.readFileSync(path.join(__dirname, name), 'utf8');
// The source without comments, so prose naming a function does not count.
const code = (name) => read(name).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');

test('no worker module imports fs', () => {
  assert.ok(runtimeFiles.length >= 7);
  for (const name of runtimeFiles) {
    assert.doesNotMatch(read(name), /from ['"](?:node:)?fs(?:\/promises)?['"]|require\(['"](?:node:)?fs/, name);
  }
});

test('the worker posts nothing as Grok and to no Grok route', () => {
  for (const name of runtimeFiles) {
    const source = read(name);
    assert.doesNotMatch(source, /['"]\/api\/grok-/, name);
    assert.doesNotMatch(source, /provider:\s*['"]grok['"]/, name);
  }
});

test('no agy flag and no agy env of the worker\'s own', () => {
  for (const name of runtimeFiles) {
    assert.doesNotMatch(read(name), /['"`]--(?:disable-telemetry|remote-|cloud_code|use_stubby|ide-mcp|dangerously|sandbox|login|yolo|always-approve|gemini-dir)/, `${name} builds no agy argument`);
    assert.doesNotMatch(code(name), /\bbuildAgyEnv\b|['"]AGY_CLI_DISABLE_AUTO_UPDATE['"]/, `${name} builds no agy env`);
  }
});

test('the seam is re-exports of the host and its link choice, no stand-in', () => {
  const seam = code(SEAM);
  for (const name of runtimeFiles) assert.doesNotMatch(read(name), /G1-SEAM/, `${name}: no stand-in left`);
  // The only functions the seam defines are the scrub with links removed
  // and, for the host's own launch refusal, the scrub that keeps them.
  assert.deepEqual([...seam.matchAll(/\bfunction\s+(\w+)/g)].map((m) => m[1]), ['scrubAgyText', 'scrubAgyRefusal']);
  assert.match(seam, /scrubWithHost\(text, '', \{ links: AGY_OUTPUT_LINKS \}\)/);
  assert.match(seam, /scrubWithHost\(text, '', \{ links: 'keep' \}\)/);
  assert.equal([...seam.matchAll(/links: 'keep'/g)].length, 1);
  assert.doesNotMatch(seam, /\b(?:const|let|var)\s+(?!AGY_OUTPUT_LINKS\b)\w+\s*=/, 'no value of its own but the link choice');
  assert.equal(runtimeFiles.filter((name) => name !== SEAM && /from ['"]\.\.\/gemini-plan\//.test(read(name))).length, 0, 'host modules only through the seam');
  assert.equal(runtimeFiles.filter((name) => /from ['"]\.\.\/\.\.\/shared\/gemini-plan\.mjs['"]/.test(read(name)) && name !== SEAM).length, 0);
});

test('agy is started only in the agent, only through the host\'s resolve and spawn wrapper', () => {
  for (const name of runtimeFiles.filter((file) => file !== AGENT)) {
    const source = code(name);
    assert.doesNotMatch(source, /['"](?:node:)?child_process['"]/, `${name} spawns nothing`);
    // The seam passes the host's two on (checked above to be re-exports only).
    if (name !== SEAM) assert.doesNotMatch(source, /\bresolveAgyLaunch\b|\bagyLaunchSpawn\b|\bresolveAgyBinary\b|\bverifyAgyFile\b/, `${name} makes no launch`);
    assert.doesNotMatch(source, /\bnew\s+(?:AcpClient|AcpClientImpl)\b/, `${name} starts no ACP client`);
    assert.doesNotMatch(source, /\bresolveBinary\s*:|\bensureHome\s*:|\ballowList\s*:/, `${name} hands the host no check of its own`);
  }
  const agent = code(AGENT);
  // One resolve, in mode acp, with only the Settings, data dir, env, platform and binary check options.
  const resolves = [...agent.matchAll(/resolveAgyLaunch\(([^)]*)\)/g)].map((m) => m[1].trim());
  assert.deepEqual(resolves, ["{ mode: 'acp', settings, dataDir, env, platform, binaryOptions }"]);
  // One ACP client, its launch from that resolve, its spawn the host's wrapper.
  assert.equal([...agent.matchAll(/new AcpClientImpl\(/g)].length, 1);
  assert.match(agent, /const launch = resolveGeminiPlanLaunch\(launchOptions\);/);
  assert.match(agent, /spawnImpl: agyLaunchSpawn\(launch, spawnImpl \|\| spawn\),/);
  assert.equal([...agent.matchAll(/\bspawn\(/g)].length, 0, 'child_process.spawn is never called directly');
  // The production caller hands in no binary check options.
  assert.doesNotMatch(code('gemini-plan-session-worker.mjs'), /binaryOptions|allowList/);
});
