// The CI workflows bootstrap pnpm into a fresh prefix and put its bin first
// on PATH. No line may run that pnpm before the tarball has matched
// packageManager's sha512, the prefix has been shown to hold the package and
// its bin links alone (a planted bin/node would run every pnpm), each link
// has resolved into the package, and the package has matched the tarball's
// files. Nothing may come from an earlier run's tool cache.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOWS = ['unit.yml', 'e2e.yml'];
// The release squash leaves the private workflows out.
const present = WORKFLOWS.every((name) => fs.existsSync(path.join(repoRoot, '.github', 'workflows', name)));

/** The run block of the step named `name`, its lines without indent or comments. */
function stepRun(text, name) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  if (start < 0) return null;
  const stepIndent = lines[start].indexOf('-');
  let i = start + 1;
  while (i < lines.length && !/^\s*run: \|\s*$/.test(lines[i])) {
    if (lines[i].trim() && lines[i].search(/\S/) <= stepIndent) return null;
    i += 1;
  }
  const runIndent = lines[i]?.search(/\S/) ?? 0;
  const body = [];
  for (i += 1; i < lines.length; i += 1) {
    if (lines[i].trim() && lines[i].search(/\S/) <= runIndent) break;
    const line = lines[i].trim();
    if (line && !line.startsWith('#')) body.push(line);
  }
  return body;
}

// A command position: line start, after $( or after ; && || |.
const RUNS_PNPM = /(?:^|\$\(|[;&|]\s*)(?:"\$PREFIX\/bin\/pnpm"|pnpm)(?:\s|$|\))/;
const FAILS = String.raw` \|\| \{ .*exit 1; \}$`;
const ls = (dir) => String.raw`test "\$\(LC_ALL=C ls -A "${dir}" \| tr '\\n' ' '\)" = `;
// The checks that must all pass after the install and before pnpm first runs.
const CHECKS = [
  ['the sha512 check', new RegExp(String.raw`^test -n "\$WANT" && test "\$\(sha512sum "\$TGZ" \| cut -d' ' -f1\)" = "\$WANT"${FAILS}`)],
  ['the prefix content check', new RegExp(`^${ls('\\$PREFIX')}"bin lib " && ${ls('\\$PREFIX/lib')}"node_modules " && ${ls('\\$PREFIX/lib/node_modules')}"pnpm "${FAILS}`)],
  ['the bin listing check', new RegExp(`^${ls('\\$PREFIX/bin')}"\\$\\(node -p "Object\\.keys\\(require\\(process\\.argv\\[1\\]\\)\\.bin\\)\\.sort\\(\\)\\.join\\(' '\\) \\+ ' '" "\\$UNPACKED/package/package\\.json"\\)"${FAILS}`)],
  ['the bin link check', /^for BIN in "\$PREFIX"\/bin\/\*; do case "\$\(realpath "\$BIN"\)" in "\$PKG"\/\*\) ;; \*\) .*exit 1 ;; esac; done$/],
  ['the realpath check', new RegExp(String.raw`^test "\$\(realpath "\$PREFIX/bin/pnpm"\)" = "\$PKG/bin/pnpm\.mjs"${FAILS}`)],
  ['the file comparison', new RegExp(String.raw`^diff -r "\$UNPACKED/package" "\$PKG"${FAILS}`)],
];

/** Why a pnpm step body lets pnpm run unchecked, or [] when it does not. */
function bootstrapProblems(body, { version }) {
  if (!body) return ['there is no pnpm step with a run block'];
  const problems = [];
  const at = (re) => body.findIndex((line) => re.test(line));
  const firstRun = at(RUNS_PNPM);
  const prefix = at(new RegExp(`^PREFIX="\\$\\(mktemp -d "\\$RUNNER_TEMP/pnpm-${version.replaceAll('.', '\\.')}-XXXXXX"\\)"$`));
  const want = at(/^WANT="\$\(node -p "require\('\.\/package\.json'\)\.packageManager\.split\('\+sha512\.'\)\[1\] \|\| ''"\)"$/);
  const fetchAt = at(/^curl -fsSL --proto '=https' -o "\$TGZ" https:\/\/registry\.npmjs\.org\/pnpm\/-\/pnpm-(\S+)\.tgz$/);
  const install = at(/(?:^|\s)npm install /);
  const unpack = at(/^tar -xzf "\$TGZ" -C "\$UNPACKED"$/);
  const pkg = at(/^PKG="\$\(realpath "\$PREFIX"\)\/lib\/node_modules\/pnpm"$/);
  if (firstRun < 0) problems.push('the step never runs the pnpm it installed');
  if (prefix < 0) problems.push(`PREFIX is not a fresh mktemp folder under RUNNER_TEMP named pnpm-${version}`);
  if (body.some((line) => /RUNNER_TOOL_CACHE|^if |^\[ /.test(line))) problems.push('the step may reuse a prefix: it names the tool cache or installs on a condition');
  if (want < 0) problems.push("WANT is not read from package.json's packageManager");
  if (fetchAt < 0) problems.push('the tarball is not fetched over https from registry.npmjs.org into $TGZ');
  else if (!body[fetchAt].endsWith(`pnpm-${version}.tgz`)) problems.push(`the tarball fetched is not pnpm ${version}`);
  if (install < 0) problems.push('npm does not install the checked tarball');
  else if (!/^npm install -g --prefix "\$PREFIX" --ignore-scripts "\$TGZ"$/.test(body[install])) problems.push('npm installs something other than the checked tarball into PREFIX, or with scripts');
  if (unpack < 0 || pkg < 0) problems.push('the tarball is not unpacked, or PKG is not the package in the prefix');
  const versionCheck = at(/^test "\$\("\$PREFIX\/bin\/pnpm" --version\)" = \S+$/);
  if (versionCheck < 0 || !body[versionCheck].endsWith(`= ${version}`)) problems.push(`the step does not check for pnpm ${version}`);
  const order = [['PREFIX', prefix], ['WANT', want], ['the fetch', fetchAt], ['the sha512 check', at(CHECKS[0][1])], ['the install', install]];
  for (let k = 1; k < order.length; k += 1) {
    if (order[k - 1][1] >= 0 && order[k][1] >= 0 && order[k - 1][1] > order[k][1]) problems.push(`${order[k - 1][0]} comes after ${order[k][0]}`);
  }
  for (const [what, re] of CHECKS) {
    const index = at(re);
    if (index < 0) { problems.push(`${what} is missing or does not fail closed`); continue; }
    if (firstRun >= 0 && firstRun < index) problems.push(`pnpm runs (line ${firstRun + 1}) before ${what} (line ${index + 1})`);
    if (what !== 'the sha512 check' && install >= 0 && index < install) problems.push(`${what} comes before the install`);
  }
  for (const line of body) {
    if (/pnpm-\d+\.\d+\.\d+/.test(line) && !line.includes(`pnpm-${version}`)) problems.push(`a line names another pnpm than ${version}: ${line}`);
  }
  return problems;
}

const read = (name) => fs.readFileSync(path.join(repoRoot, '.github', 'workflows', name), 'utf8');

test('each workflow checks the pnpm it bootstraps before any line runs it', { skip: !present && 'no private workflows here' }, () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const version = /^pnpm@(\d+\.\d+\.\d+)\+sha512\.[0-9a-f]{128}$/.exec(manifest.packageManager)?.[1];
  assert.ok(version, 'packageManager pins pnpm@<version>+sha512.<hex>');
  const bodies = WORKFLOWS.map((name) => {
    const text = read(name);
    const body = stepRun(text, 'pnpm');
    assert.deepEqual(bootstrapProblems(body, { version }), [], name);
    // No earlier step runs pnpm either.
    const before = text.slice(0, text.indexOf('- name: pnpm')).split(/\r?\n/).filter((line) => !line.trim().startsWith('#'));
    assert.equal(before.some((line) => RUNS_PNPM.test(line.trim().replace(/^- run: |^run: /, ''))), false, `${name}: a step before the pnpm step runs pnpm`);
    return body;
  });
  assert.deepEqual(bodies[1], bodies[0], 'unit.yml and e2e.yml bootstrap pnpm alike');
});

test('the bootstrap check refuses pnpm runs before any check, and a reused prefix (fixtures)', () => {
  const good = [
    'PREFIX="$(mktemp -d "$RUNNER_TEMP/pnpm-1.2.3-XXXXXX")"',
    'TGZ="$RUNNER_TEMP/pnpm-1.2.3.tgz"',
    `WANT="$(node -p "require('./package.json').packageManager.split('+sha512.')[1] || ''")"`,
    "curl -fsSL --proto '=https' -o \"$TGZ\" https://registry.npmjs.org/pnpm/-/pnpm-1.2.3.tgz",
    'test -n "$WANT" && test "$(sha512sum "$TGZ" | cut -d\' \' -f1)" = "$WANT" || { echo "mismatch"; exit 1; }',
    'npm install -g --prefix "$PREFIX" --ignore-scripts "$TGZ"',
    'UNPACKED="$(mktemp -d "$RUNNER_TEMP/pnpm-XXXXXX")"',
    'tar -xzf "$TGZ" -C "$UNPACKED"',
    'PKG="$(realpath "$PREFIX")/lib/node_modules/pnpm"',
    `test "$(LC_ALL=C ls -A "$PREFIX" | tr '\\n' ' ')" = "bin lib " && test "$(LC_ALL=C ls -A "$PREFIX/lib" | tr '\\n' ' ')" = "node_modules " && test "$(LC_ALL=C ls -A "$PREFIX/lib/node_modules" | tr '\\n' ' ')" = "pnpm " || { echo "more"; exit 1; }`,
    `test "$(LC_ALL=C ls -A "$PREFIX/bin" | tr '\\n' ' ')" = "$(node -p "Object.keys(require(process.argv[1]).bin).sort().join(' ') + ' '" "$UNPACKED/package/package.json")" || { echo "bins"; exit 1; }`,
    'for BIN in "$PREFIX"/bin/*; do case "$(realpath "$BIN")" in "$PKG"/*) ;; *) echo "outside"; exit 1 ;; esac; done',
    'test "$(realpath "$PREFIX/bin/pnpm")" = "$PKG/bin/pnpm.mjs" || { echo "outside"; exit 1; }',
    'diff -r "$UNPACKED/package" "$PKG" || { echo "differs"; exit 1; }',
    'test "$("$PREFIX/bin/pnpm" --version)" = 1.2.3',
    'echo "$PREFIX/bin" >> "$GITHUB_PATH"',
  ];
  const check = (body) => bootstrapProblems(body, { version: '1.2.3' }).join('\n');
  assert.equal(check(good), '');
  const without = (re) => good.filter((line) => !re.test(line));
  const runAt = good.findIndex((line) => line.includes('--version'));
  const moved = (re) => { const rest = without(re); rest.splice(runAt, 0, good.find((line) => re.test(line))); return rest; };
  for (const [what, re] of [
    ['the sha512 check', /sha512sum/],
    ['the prefix content check', /"bin lib "/],
    ['the bin listing check', /ls -A "\$PREFIX\/bin"/],
    ['the bin link check', /^for BIN/],
    ['the realpath check', /^test "\$\(realpath/],
    ['the file comparison', /^diff -r/],
  ]) {
    assert.match(check(without(re)), new RegExp(`${what} is missing`), `${what} dropped`);
    assert.match(check(moved(re)), new RegExp(`pnpm runs \\(line ${runAt}\\) before ${what}`), `${what} after the first run`);
  }
  // The old forms: a tool-cache prefix reused, a cached pnpm run first.
  assert.match(check(good.map((line) => line.replace('$(mktemp -d "$RUNNER_TEMP/pnpm-1.2.3-XXXXXX")', '$RUNNER_TOOL_CACHE/pnpm-1.2.3'))), /not a fresh mktemp folder[\s\S]*may reuse a prefix/);
  assert.match(check(good.flatMap((line) => (line.startsWith('npm install') ? ['if [ ! -e "$PREFIX/bin/pnpm" ]; then', line, 'fi'] : [line]))), /installs on a condition/);
  assert.match(check(['if [ "$("$PREFIX/bin/pnpm" --version 2>/dev/null)" != 1.2.3 ]; then', ...good]), /pnpm runs \(line 1\) before the sha512 check/);
  assert.match(check(good.map((line) => line.replace(' = "bin lib "', ' = "bin etc lib "'))), /prefix content check is missing/);
  assert.match(check(good.map((line) => line.replace('"$TGZ"\'', '').replace('--ignore-scripts "$TGZ"', '--ignore-scripts pnpm@1.2.3'))), /other than the checked tarball/);
  assert.match(check(good.map((line) => line.replace(' --ignore-scripts', ''))), /or with scripts/);
  assert.match(check(good.map((line) => line.replace('pnpm-1.2.3.tgz', 'pnpm-1.2.4.tgz'))), /not pnpm 1\.2\.3/);
  assert.match(check(good.map((line) => line.replace('--version)" = 1.2.3', '--version)" = 1.2.4'))), /does not check for pnpm 1\.2\.3/);
  assert.match(check(good.map((line) => line.replace('|| { echo "bins"; exit 1; }', ''))), /bin listing check is missing or does not fail closed/);
  assert.match(check(['pnpm install --frozen-lockfile', ...good]), /pnpm runs \(line 1\)/);
  assert.equal(check(null), 'there is no pnpm step with a run block');
});

// pnpm hands a `--` after the script name to the script as an argument
// (`pnpm run a -- -m x` gives ["--", "-m", "x"]): Playwright would read the
// arguments after it as file filters, and land.mjs refuses it.
const DASH_DASH = /\bpnpm(?: run)? [\w:.-]+ --(?:\s|$)/;

function dashDashLines(text, file) {
  return text.split(/\r?\n/).flatMap((line, i) => (DASH_DASH.test(line) ? [`${file}:${i + 1}: ${line.trim()}`] : []));
}

test('no workflow or script passes a `--` to pnpm run', () => {
  const found = [];
  const workflows = path.join(repoRoot, '.github', 'workflows');
  if (fs.existsSync(workflows)) {
    for (const name of fs.readdirSync(workflows).filter((file) => /\.ya?ml$/.test(file))) found.push(...dashDashLines(read(name), `.github/workflows/${name}`));
  }
  for (const name of fs.readdirSync(path.join(repoRoot, 'scripts')).filter((file) => file.endsWith('.mjs') && !file.endsWith('.test.mjs'))) {
    found.push(...dashDashLines(fs.readFileSync(path.join(repoRoot, 'scripts', name), 'utf8'), `scripts/${name}`));
  }
  assert.deepEqual(found, []);
});

test('the `--` check (fixtures)', () => {
  assert.equal(dashDashLines('run: pnpm run test:e2e -- --reporter=list "$@"', 'e2e.yml').length, 1);
  assert.equal(dashDashLines('pnpm test -- --grep x', 'a').length, 1);
  assert.equal(dashDashLines('pnpm run land --', 'a').length, 1);
  assert.deepEqual(dashDashLines('run: eval "set -- $SPECS"; pnpm run test:e2e --reporter=list,html "$@"', 'e2e.yml'), []);
  assert.deepEqual(dashDashLines('pnpm run land -m "Subject"\nnpm pack --json', 'a'), []);
});

test('stepRun reads one step\'s run block (fixture)', () => {
  const yaml = [
    'steps:',
    '  - name: other',
    '    run: echo other',
    '  - name: pnpm',
    "    if: steps.window.outputs.run == 'true'",
    '    run: |',
    '      A=1',
    '      # a comment',
    '      echo "$A"',
    '',
    '  - run: pnpm install',
  ].join('\n');
  assert.deepEqual(stepRun(yaml, 'pnpm'), ['A=1', 'echo "$A"']);
  assert.equal(stepRun(yaml, 'other'), null, 'a one-line run is no block');
  assert.equal(stepRun(yaml, 'missing'), null);
});
