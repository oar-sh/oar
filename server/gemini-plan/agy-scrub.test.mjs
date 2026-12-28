import test from 'node:test';
import assert from 'node:assert/strict';

import { encodedCodePattern, scrubAgyPaths, scrubAgyText, scrubTokenFields } from './agy-scrub.mjs';

// platform-agnostic: scrubAgyPaths reads every path shape as plain text, on any host.
test('absolute paths keep only their last part, short ones nothing; other text stays', () => {
  assert.equal(scrubAgyPaths("ENOENT: no such file or directory, mkdir '/home/dev/data/gemini-plan/usage-home'"), "ENOENT: no such file or directory, mkdir '…/usage-home'");
  assert.equal(scrubAgyPaths('open /home/dev failed'), 'open … failed');
  assert.equal(scrubAgyPaths("junction 'C:\\Users\\Dev Name\\AppData\\oar\\home'"), "junction '…/home'");
  assert.equal(scrubAgyPaths('share \\\\host\\share\\dev\\oar\\x.json gone'), 'share …/x.json gone');
  assert.equal(scrubAgyPaths('D:/data/dev/oar/home missing'), '…/home missing');
  assert.equal(scrubAgyPaths('3/4 left, a/b relative, see [link removed], ratio 1/2'), '3/4 left, a/b relative, see [link removed], ratio 1/2');
  assert.equal(scrubAgyPaths(null), '');
  // Right after a colon, and as a file:// link.
  assert.equal(scrubAgyPaths('open:/home/dev/.oar/data/x.txt failed'), 'open:…/x.txt failed');
  assert.equal(scrubAgyPaths('see file:///home/dev/.oar/data/x.txt'), 'see …/x.txt');
  assert.equal(scrubAgyPaths("at 'file:///home/dev/.oar/x.txt'"), "at '…/x.txt'");
  // A space inside an unquoted path, an apostrophe inside a quoted or bare one.
  assert.equal(scrubAgyPaths('mkdir /home/Dev Person/.oar/data/x.txt: denied'), 'mkdir …/x.txt: denied');
  assert.equal(scrubAgyPaths("lstat '/home/o'name/.oar/data/x.txt'"), "lstat '…/x.txt'");
  assert.equal(scrubAgyPaths('lstat /home/o\'name/.oar/data/x.txt'), 'lstat …/x.txt');
  assert.doesNotMatch(scrubAgyPaths("a '/home/o'name/x' b /home/Dev Person/y/z c open:/home/dev/q/r"), /Person|name|dev/);
  // Web links are not paths.
  assert.equal(scrubAgyPaths('see https://example.com/a/b/c'), 'see https://example.com/a/b/c');
  // Linear with capitalised words and runs of spaces too.
  scrubAgyPaths(`/a/ ${'Bbbb '.repeat(20_000)}`);
  scrubAgyPaths(`C:\\a${'        B'.repeat(20_000)}`);
  scrubAgyPaths(`/a/b${' '.repeat(50_000)}/`);
  // Linear on a long run of slashes and letters.
  const started = Date.now();
  scrubAgyPaths(`/${'a/'.repeat(50_000)}`);
  scrubAgyPaths(`'/${'a'.repeat(50_000)}`);
  scrubAgyPaths(`/a ${'b '.repeat(50_000)}`);
  scrubAgyPaths(`/a ${'bbbb '.repeat(20_000)}/`);
  scrubAgyPaths(`'/${"a'".repeat(50_000)}`);
  scrubAgyPaths(`file:${'/'.repeat(50_000)}`);
  assert.ok(Date.now() - started < 2000);
});

// The Why-text nits (shapes of agy's and Node's error lines; neutral names).
test('a dot, colon or other mark before a space never ends a path: a folder name may hold one', () => {
  // Each row is what the scrub before 0.9.50 showed; none may show more.
  const rows = [
    ['spawn C:\\Users\\A. Example\\AppData\\Local\\agy\\bin\\agy.exe ENOENT', 'spawn …/agy.exe ENOENT'],
    ['mkdir /Users/A. Example/.oar/data/x.txt failed', 'mkdir …/x.txt failed'],
    ['open /My Disk/Dev Person/y/a.txt failed', 'open …/a.txt failed'],
    ["open /o'name/projects/secret/a.txt failed", 'open …/a.txt failed'],
    ['spawn \\\\fileserver\\share\\Dev Person\\agy\\agy.exe ENOENT', 'spawn …/agy.exe ENOENT'],
    ['open /home/brötchen-käse/projekt/a.txt failed', 'open …/a.txt failed'],
    ['open /home/Dev! Person/q/a.txt failed', 'open …/a.txt failed'],
    ['open /home/Dev: Person/q/a.txt failed', 'open …/a.txt failed'],
    // Prose with a slash right after a path goes with it, as before.
    ['read /home/dev/.oar/data/x.txt: input/output error', 'read …/output error'],
    ['open /home/dev/q/r. and/or retry', 'open …/or retry'],
  ];
  for (const [line, expected] of rows) assert.equal(scrubAgyPaths(line), expected, line);
  // A spaced folder before a slash belongs to the path; a mark ending the text is prose.
  assert.equal(scrubAgyPaths('mkdir /home/Dev Person/.oar/data/x.txt: denied'), 'mkdir …/x.txt: denied');
  assert.equal(scrubAgyPaths('missing: /home/dev/q/r.'), 'missing: …/r.');
  assert.equal(scrubAgyPaths('scandir /home/dev: denied'), 'scandir …: denied');
});

test('a joined path shows its last part only when the one-space scrub shows that name as a whole part', () => {
  // Two short paths with spaces between them: the one-space rule shows neither name.
  assert.equal(scrubAgyPaths('/x  C:\\Users\\Dev'), '…');
  assert.equal(scrubAgyPaths('/  C:\\Dev/x.txt'), '…');
  // Letters inside a longer name the one-space rule shows are no whole part.
  assert.equal(scrubAgyPaths('/a/b/Alpha  C:\\x\\Al'), '…');
  assert.equal(scrubAgyPaths('/a/b/Al  C:\\x\\Alpha'), '…');
  // The same name as a whole part still shows.
  assert.equal(scrubAgyPaths('/a/b/Alpha  C:\\x\\Alpha'), '…/Alpha');
});

test('the path scrub stays linear on inputs of 100k characters and more', () => {
  const started = Date.now();
  scrubAgyPaths(`/a ${'B  '.repeat(40_000)}`);
  scrubAgyPaths(`C:\\a${'       Bb'.repeat(15_000)}`);
  scrubAgyPaths(`/a/ ${'Q. '.repeat(40_000)}/`);
  scrubAgyPaths(`/${'ä/'.repeat(60_000)}`);
  scrubAgyPaths(`${'/a  '.repeat(30_000)}x`);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});

test('unquoted names with two spaces, or a spaced last part, are hidden whole', () => {
  assert.equal(scrubAgyPaths('mkdir /home/Dev  Person/.oar/data/x.txt failed'), 'mkdir …/x.txt failed');
  assert.equal(scrubAgyPaths('lstat C:\\Users\\Dev  Person\\AppData\\oar\\home gone'), 'lstat …/home gone');
  // The user folder as the last part: nothing of it shows.
  assert.equal(scrubAgyPaths('EPERM: operation not permitted, open C:\\Users\\Dev Person'), 'EPERM: operation not permitted, open …');
  assert.equal(scrubAgyPaths('scandir /home/Dev Person: denied'), 'scandir …: denied');
  assert.equal(scrubAgyPaths('scandir /Users/Dev  Person, retry'), 'scandir …, retry');
  for (const line of ['open C:\\Users\\Dev Person', 'open /home/Dev  Person/x', 'open /Users/Dev Person: denied']) {
    assert.doesNotMatch(scrubAgyPaths(line), /Person|Dev/, line);
  }
  // A lower-case word after a short path stays prose.
  assert.equal(scrubAgyPaths('open /home/dev failed'), 'open … failed');
});

test('a slash command in prose is no path', () => {
  assert.equal(scrubAgyPaths('Not signed in: run /login first'), 'Not signed in: run /login first');
  assert.equal(scrubAgyPaths('type /usage or /model to see more'), 'type /usage or /model to see more');
  assert.equal(scrubAgyPaths('Run /login.'), 'Run /login.');
  assert.equal(scrubAgyPaths('then /model: pick one'), 'then /model: pick one');
  // A real path still goes, and so does a spaced single part.
  assert.equal(scrubAgyPaths('run /login first, then open /home/dev/x'), 'run /login first, then open …/x');
  assert.equal(scrubAgyPaths('open /Dev Person: denied'), 'open …: denied');
});

// ── The pasted code, percent-encoded ─────────────────────────────────────────

test('the pasted code is scrubbed percent-encoded in upper, lower and mixed case', () => {
  const code = '4/0Ab+cd=ef gh?ij&kl#mn:op@qr';
  const upper = encodeURIComponent(code);
  const lower = upper.replace(/%[0-9A-F]{2}/g, (byte) => byte.toLowerCase());
  const mixed = upper.replace(/%([0-9A-F])([0-9A-F])/g, (_, a, b) => `%${a.toLowerCase()}${b}`);
  // Only some characters encoded, the way a browser leaves `/` and `:` alone.
  const partly = code.replace(/[+= ?&#@]/g, (char) => encodeURIComponent(char).toLowerCase());
  for (const [name, form] of [['upper', upper], ['lower', lower], ['mixed', mixed], ['partly', partly], ['plain', code]]) {
    const out = scrubAgyText(`agy said: redirect?code=${form}&scope=x and ${form}`, code);
    assert.doesNotMatch(out, /Ab(?:\+|%2B)cd/i, name);
    assert.doesNotMatch(out, /gh(?:\?|%3F)ij/i, name);
    assert.match(out, /scope=x/, name);
  }
  // Each encoded character a code can hold, in both cases.
  for (const char of ['/', '+', '=', '?', '&', '#', '%', ':', '@', ' ', '"', '\\']) {
    const value = `fakeCODE${char}tail`;
    const byte = encodeURIComponent(char);
    for (const form of [byte.toUpperCase(), byte.toLowerCase()]) {
      assert.equal(scrubAgyText(`x fakeCODE${form}tail y`, value), 'x [redacted] y', `${char} ${form}`);
    }
  }
});

test('the encoded-code pattern matches the code only, and a short code builds none', () => {
  assert.equal('fakeCODE%2ftail fakeCODEXtail'.replace(encodedCodePattern('fakeCODE/tail'), '#'), '# fakeCODEXtail');
  assert.equal(scrubAgyText('abc abc%2F', 'ab/'), 'abc abc%2F');
});

// ── Token fields by name ─────────────────────────────────────────────────────

test('token fields: plain, quoted JSON, single-quoted, escaped to any depth; the names stay', () => {
  for (const name of ['access_token', 'refresh_token', 'id_token', 'client_secret']) {
    const cases = [
      `${name}=fakeVALUE1 next`,
      `${name}: fakeVALUE1 next`,
      `{"${name}":"fakeVALUE1","next":1}`,
      `{"${name}" : "fakeVALUE1", "next": 1}`,
      `{\\"${name}\\":\\"fakeVALUE1\\",\\"next\\":1}`,
      `{\\\\\\"${name}\\\\\\":\\\\\\"fakeVALUE1\\\\\\",\\\\\\"next\\\\\\":1}`,
      `{'${name}': 'fakeVALUE1', 'next': 1}`,
      `${name}="fakeVALUE1" next`,
      `https://example.com/cb?${name}=fakeVALUE1&next=1`,
    ];
    for (const line of cases) {
      // Links kept (by name) so the field inside the link is seen scrubbed.
      const out = scrubAgyText(line, '', { links: 'keep' });
      assert.doesNotMatch(out, /fakeVALUE1/, line);
      assert.doesNotMatch(scrubAgyText(line), /fakeVALUE1/, line);
      assert.ok(out.includes(name), line);
      assert.match(out, /next/, line);
    }
  }
});

test('an escaped-slash value is scrubbed whole', () => {
  assert.equal(scrubAgyText('"access_token":"abc\\/def"'), '"access_token":"[redacted]"');
  assert.equal(scrubTokenFields('{"refresh_token":"1\\/\\/0abc\\\\/def","x":1}'), '{"refresh_token":"[redacted]","x":1}');
});

test('look-alike names and empty values are left alone', () => {
  for (const line of ['my_access_token_count=5', 'access_tokens=5', 'refresh_token_url', '"id_token": ""', 'client_secret:']) {
    assert.equal(scrubTokenFields(line), line, line);
  }
});

test('Bearer values in any case, Authorization headers', () => {
  for (const line of ['Authorization: Bearer fakeBEARERvalue', 'authorization: bearer fakeBEARERvalue', 'curl -H "Authorization: BEARER fakeBEARERvalue"']) {
    const out = scrubAgyText(line);
    assert.doesNotMatch(out, /fakeBEARERvalue/, line);
  }
});

test('links go unless the caller keeps them by name', () => {
  const line = 'see https://accounts.google.com/o/oauth2/auth?client_id=x&code=fakeCODEvalue';
  assert.equal(scrubAgyText(line), 'see [link removed]');
  assert.equal(scrubAgyText(line, ''), 'see [link removed]');
  assert.equal(scrubAgyText(line, '', {}), 'see [link removed]');
  assert.equal(scrubAgyText(line, '', { links: 'remove' }), 'see [link removed]');
  for (const links of ['Keep', 'KEEP', 'yes', true, 1, null, '']) {
    assert.equal(scrubAgyText(line, '', { links }), 'see [link removed]', String(links));
  }
  // Kept only on request, and still scrubbed.
  const kept = scrubAgyText(line, '', { links: 'keep' });
  assert.match(kept, /https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?client_id=x&code=\[redacted\]/);
  assert.doesNotMatch(kept, /fakeCODEvalue/);
});

// ── Linear time ──────────────────────────────────────────────────────────────

test('64 KB of backslashes and quotes, with and without token names, scrubs in well under 100 ms', () => {
  const size = 64 * 1024;
  const inputs = [
    '\\'.repeat(size),
    '\\"'.repeat(size / 2),
    `"access_token":"${'\\'.repeat(size)}"`,
    `\\"access_token${'\\'.repeat(size)}`,
    `access_token${'\\"'.repeat(size / 2)}:`,
    'access_token\\"'.repeat(size / 14),
    `'access_token': '${"\\'".repeat(size / 2)}`,
    `4${'\\'.repeat(size)}/0`,
    `1${'\\/'.repeat(size / 2)}`,
    `bearer${' '.repeat(size)}`,
  ];
  for (const input of inputs) {
    scrubAgyText(input, 'fake/code+value');
    const started = process.hrtime.bigint();
    scrubAgyText(input, 'fake/code+value');
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(ms < 100, `${ms.toFixed(1)} ms for ${JSON.stringify(input.slice(0, 24))}…`);
  }
});

// ── G2's scrub cases ─────────────────────────────────────────────────────────
// Taken from server/gemini-plan-worker/agy-host-interface.test.mjs at a2824053
// (feat/gemini-plan-core), the three scrub tests, unchanged but for the import.

test('G2: spawn-error scrub hides codes and tokens', () => {
  const line = 'token ya29.fakeFAKEfake and 1//0fakeRefreshValue1 code=4/0fakeAuthCode123 at https://example.com/cb?code=abc&x=1';
  const clean = scrubAgyText(line, '', { links: 'keep' });
  assert.doesNotMatch(clean, /ya29\.fake|1\/\/0fake|4\/0fake|code=abc/);
  assert.match(clean, /x=1/);
  // By default the link goes whole.
  assert.equal(scrubAgyText(line), 'token [redacted] and [redacted] code=[redacted] at [link removed]');
});

test('G2: a token inside a JSON string is scrubbed, quoted and escaped forms alike', () => {
  for (const name of ['access_token', 'refresh_token', 'id_token', 'client_secret']) {
    const quoted = scrubAgyText(`{"${name}": "fakeQUOTEDsecret", "expires_in": 3599}`);
    assert.doesNotMatch(quoted, /fakeQUOTEDsecret/, name);
    assert.match(quoted, /"expires_in": 3599/, name);
    const escaped = scrubAgyText(`body="{\\"${name}\\":\\"fakeESCAPEDsecret\\",\\"scope\\":\\"x\\"}"`);
    assert.doesNotMatch(escaped, /fakeESCAPEDsecret/, name);
    assert.match(escaped, /\\"scope\\":\\"x\\"/, name);
  }
});

test('G2: doubly escaped JSON, escaped slashes, single quotes and quoted values are scrubbed', () => {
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
