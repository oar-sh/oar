import test from 'node:test';
import assert from 'node:assert/strict';

import * as seam from './agy-host-interface.mjs';
import * as shared from '../../shared/gemini-plan.mjs';
import * as agyArgs from '../gemini-plan/agy-args.mjs';
import * as agyEnv from '../gemini-plan/agy-env.mjs';
import * as agyLaunch from '../gemini-plan/agy-launch.mjs';
import * as agyBinary from '../gemini-plan/agy-binary.mjs';
import * as agyScrub from '../gemini-plan/agy-scrub.mjs';

const { AGY_OUTPUT_LINKS, checkAgentInfo, classifySpawnError, scrubAgyText } = seam;

test('every host name the worker uses is the host module\'s own export, no stand-in', () => {
  const host = {
    GEMINI_PLAN_PROVIDER_ID: shared.GEMINI_PLAN_PROVIDER_ID,
    AGY_ALLOW_LIST: shared.AGY_ALLOW_LIST,
    AGY_CLIENT_CAPABILITIES: shared.AGY_CLIENT_CAPABILITIES,
    GEMINI_PLAN_ERROR_CODES: shared.GEMINI_PLAN_CODES,
    assertAgyArgs: agyArgs.assertAgyArgs,
    AGY_AUTO_UPDATE_ENV: agyEnv.AGY_AUTO_UPDATE_ENV,
    AGY_AUTO_UPDATE_VALUE: agyEnv.AGY_AUTO_UPDATE_VALUE,
    resolveAgyLaunch: agyLaunch.resolveAgyLaunch,
    agyLaunchSpawn: agyLaunch.agyLaunchSpawn,
    checkAgentInfo: agyBinary.checkAgentInfo,
    classifySpawnError: agyBinary.classifySpawnError,
    classifyAgyExit: agyBinary.classifyAgyExit,
    geminiPlanModelNeedsTelemetry: shared.geminiPlanModelNeedsTelemetry,
  };
  for (const [name, value] of Object.entries(host)) {
    assert.ok(value !== undefined, `${name} exists in the host`);
    assert.equal(seam[name], value, `${name} is the host's own`);
  }
  // The seam exports nothing else but the link choice and its two scrubs.
  assert.deepEqual(Object.keys(seam).sort(), [...Object.keys(host), 'AGY_OUTPUT_LINKS', 'scrubAgyRefusal', 'scrubAgyText'].sort());
});

test('the worker scrubs agy\'s text with links removed, through the host\'s scrub', () => {
  assert.equal(AGY_OUTPUT_LINKS, 'remove');
  const line = 'error: see https://accounts.example.com/o/oauth2/auth?code=abc&state=1 or http://localhost:8085/cb';
  const clean = scrubAgyText(line);
  assert.doesNotMatch(clean, /https?:\/\//);
  assert.match(clean, /\[link removed\]/);
  assert.equal(clean, agyScrub.scrubAgyText(line, '', { links: 'remove' }));
  // The host's default removes links too; keeping them is asked by name.
  assert.equal(agyScrub.scrubAgyText(line), clean);
});

test('the host\'s own launch refusal keeps its links, still scrubbed', () => {
  const text = 'not on OAR\'s list. Install 1.6.4: https://github.com/google-antigravity/antigravity-cli/releases/tag/1.6.4 or curl -fsSL https://antigravity.google/cli/install.sh | bash (token ya29.fakeFAKEfake)';
  const kept = seam.scrubAgyRefusal(text);
  assert.match(kept, /https:\/\/github\.com\/google-antigravity\/antigravity-cli\/releases\/tag\/1\.6\.4/);
  assert.match(kept, /curl -fsSL https:\/\/antigravity\.google\/cli\/install\.sh \| bash/);
  assert.doesNotMatch(kept, /ya29\.fake/);
  assert.equal(kept, agyScrub.scrubAgyText(text, '', { links: 'keep' }));
  assert.doesNotMatch(scrubAgyText(text), /https:/);
});

test('the version gate takes only the verified entry version on protocol 1', () => {
  const entry = { version: '1.6.4', platform: 'linux-x64' };
  assert.equal(checkAgentInfo({ protocolVersion: 1, agentInfo: { version: '1.6.4' } }, entry).ok, true);
  const newer = checkAgentInfo({ protocolVersion: 1, agentInfo: { version: '1.6.5' } }, entry);
  assert.equal(newer.ok, false);
  assert.equal(newer.code, 'gemini-plan.agy_unsupported');
  assert.equal(newer.found, '1.6.5');
  assert.equal(checkAgentInfo({ protocolVersion: 2, agentInfo: { version: '1.6.4' } }, entry).ok, false);
  assert.equal(checkAgentInfo({}, entry).ok, false);
});

test('spawn errors map to the host codes, and the scrub hides codes and tokens', () => {
  assert.equal(classifySpawnError({ code: 'ENOENT' }).code, 'gemini-plan.agy_missing');
  assert.equal(classifySpawnError({ code: 'EACCES' }).code, 'gemini-plan.agy_not_executable');
  const line = 'token ya29.fakeFAKEfake and 1//0fakeRefreshValue1 code=4/0fakeAuthCode123 at https://example.com/cb?code=abc&x=1';
  const clean = scrubAgyText(line);
  assert.doesNotMatch(clean, /ya29\.fake|1\/\/0fake|4\/0fake|code=abc/);
});

test('a token inside a JSON string is scrubbed, quoted and escaped forms alike', () => {
  for (const name of ['access_token', 'refresh_token', 'id_token', 'client_secret']) {
    const quoted = scrubAgyText(`{"${name}": "fakeQUOTEDsecret", "expires_in": 3599}`);
    assert.doesNotMatch(quoted, /fakeQUOTEDsecret/, name);
    assert.match(quoted, /"expires_in": 3599/, name);
    const escaped = scrubAgyText(`body="{\\"${name}\\":\\"fakeESCAPEDsecret\\",\\"scope\\":\\"x\\"}"`);
    assert.doesNotMatch(escaped, /fakeESCAPEDsecret/, name);
    assert.match(escaped, /\\"scope\\":\\"x\\"/, name);
  }
});

test('doubly escaped JSON, escaped slashes, single quotes and quoted values are scrubbed', () => {
  // JSON inside a JSON string inside a JSON string.
  const doubly = scrubAgyText('{"log":"{\\"body\\":\\"{\\\\\\"access_token\\\\\\":\\\\\\"fakeDOUBLYsecret\\\\\\"}\\"}"}');
  assert.doesNotMatch(doubly, /fakeDOUBLYsecret/);
  // A refresh token with JSON-escaped slashes, alone and under its key.
  const slashes = scrubAgyText('token 1\\/\\/0fakeSLASHEDrefresh-token and {"refresh_token":"1\\/\\/0fakeKEYEDrefresh"}');
  assert.doesNotMatch(slashes, /fakeSLASHED|fakeKEYED|\\\/\\\/0/);
  const code = scrubAgyText('code 4\\/0fakeESCAPEDcode-value');
  assert.doesNotMatch(code, /fakeESCAPEDcode/);
  // Single-quoted keys and values.
  const single = scrubAgyText("{'access_token': 'fakeSINGLEsecret', 'scope': 'x'}");
  assert.doesNotMatch(single, /fakeSINGLEsecret/);
  assert.match(single, /'scope': 'x'/);
  // name="value" and name='value'.
  assert.doesNotMatch(scrubAgyText('access_token="fakeDQUOTEDvalue" next'), /fakeDQUOTEDvalue/);
  assert.doesNotMatch(scrubAgyText("client_secret='fakeSQUOTEDvalue' next"), /fakeSQUOTEDvalue/);
});
