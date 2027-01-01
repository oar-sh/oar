# Developing

This document covers day-to-day development workflows for the web relay and its session workers,
plus the relay internals that used to live in the README. The
[README](README.md) is written for people who install and use OAR.

## Naming: OAR vs "copilot"

The product is **OAR — Open Agent Relay** (`@oar-sh/oar`, binary `oar`). Write it
`OAR` in prose and `oar` in code. Many internals deliberately still say
"copilot": the `COPILOT_WEB_RELAY_*` env vars, `.copilot/`-derived host paths,
DB tables and cookies either address the real GitHub Copilot CLI's contracts or
are invisible identifiers whose rename would only buy a migration. Do not "fix"
them in passing — the deferred rename list lives in
`docs/plans/oar-rebrand-and-release.md` §11. The database file did get the
product's name in 0.9.20: `oar.db` for a new database, `copilot.db` still read
on installs from before (see [The database file and its backups](#the-database-file-and-its-backups)).

## Rules for coding agents

These rules apply to any agent working in this repository (they were in the README until 0.9.3):

- Do not restart the web relay unless the user has explicitly given permission. If a manual
  restart is requested, use `POST /api/relay/shutdown` only — never restart the relay by killing
  processes (see [Manual relay control](#manual-relay-control)).
- Do not run tests that spawn Copilot CLI clients unless the user explicitly permits it.
  Unit tests (`pnpm test`) and e2e tests (`pnpm run test:e2e`) are isolated from a live relay and
  may run beside it; see [Tests](#tests).
- Work on a topic branch, never on `main`. Push it to the private remote `work` (a bare
  `git push` does that), never to `origin`. Land finished work with `pnpm run land`. Never pass
  `--no-verify` to `git push`, and never set the `OAR_ALLOW_PUBLIC_*` variables unless the user
  asked for exactly that (see [Branches and landing](#branches-and-landing)).
- Invent every name that goes into a fixture, a comment, a doc or a commit message. Do not copy
  what a live relay, a log or this machine shows you: session titles, repository slugs, branch
  names, ticket ids, accounts, hosts.
- Install the checkout with `pnpm install --frozen-lockfile` and run its scripts with pnpm. Never
  run `npm install` or `npm ci` at the root: it writes a `package-lock.json`, which the tests and
  the pre-push hook refuse. npm stays for the SDK pin locks, the test SDK folder, packing and the
  npm-policy tests (see [Dependencies: pnpm and the npm tools](#dependencies-pnpm-and-the-npm-tools)).
  Never install through a `node_modules` that is a link to another checkout's.
- Do not add a dependency the repository does not use yet (a package, a binary, a tool the build
  or the tests call) without a check of the exact version first: its public source and whether
  the published artefact matches it, the licence, the publisher and release history, what the
  artefact contains (binaries, WebAssembly, encoded blobs, install scripts, network calls), its
  own dependencies, known advisories, and one or two alternatives. Record the result (adopt,
  adopt with conditions, reject) with its evidence in the plan or the pull request; only a clear
  adopt goes in. A package from the maintainers of something the repository already depends on,
  or a long-established and widely used one, needs no such check; when in doubt, it does.

`.github/copilot-instructions.md` carries the same restart policy for Copilot sessions.

## Repository layout

```text
oar/
├── bin/                            # The `oar` command (oar.js)
├── docs/                           # User guides behind the README, preview-server guide, Copilot BYOK notes, SDK feature tracker
├── scripts/                        # Proof, live-check and maintenance scripts (agent-sdk-lock.mjs writes the pins lockfiles)
├── server/
│   ├── agent-sdks/                 # Pins of the agent SDKs (and koffi) the relay installs on demand: pin.json, pin-lock.json, entries
│   ├── claude-api-worker/          # Claude API session worker (the Claude worker on a Claude Console API key)
│   ├── claude-cloud-worker/        # Claude Cloud session worker (follows a cloud session's event stream; runs no agent itself)
│   ├── claude-worker/              # Claude Agent SDK session worker (turn runner, ask-user bridge, attachments)
│   ├── copilot-worker/             # Copilot SDK session worker for Copilot, OpenAI BYOK and OpenAI image sessions (steering, background tasks, questions)
│   ├── cursor-worker/              # Cursor Agent SDK session worker (turn runner, mode nudges, auth retry)
│   ├── deepseek-worker/            # DeepSeek session worker (the Claude worker against DeepSeek's Anthropic-compatible API)
│   ├── gemini-plan/                # Antigravity (Google AI plan) host: agy locate and verify, args, env, private home, sign-in, settings
│   ├── gemini-plan-worker/         # Antigravity (Google AI plan) session worker over ACP (drives the user's agy)
│   ├── grok-worker/                # Grok CLI session worker over ACP
│   ├── migrations/                 # Database migrations
│   ├── model-bridge/               # OpenAI API and Gemini session worker (the Claude worker against a local Messages bridge)
│   ├── public/                     # Browser app (index.html, app/ modules, PWA shell, vendor/ browser libraries)
│   ├── repositories/               # SQLite data access
│   ├── routes/                     # Express route registration
│   ├── services/                   # Relay services (workers, usage, images, tunnels, previews, updates)
│   ├── tools/                      # Diagnostic tools (OpenAI BYOK capture proxy)
│   ├── server.js                   # Entry point: supervisor plus relay runtime
│   └── server-runtime.mjs          # Express + Socket.IO relay server
├── shared/                         # Code shared by the server and the workers
│   ├── claude-cloud/               # Claude Cloud API client, credentials reader, repository and branch rules
│   └── worker-runtime/             # Common worker plumbing (relay API client, heartbeat, worker link)
├── tests/                          # Playwright end-to-end suite and its isolated relay harness
├── CHANGELOG.md
├── DEVELOPING.md                   # Development workflows, tests, relay internals
└── README.md
```

## Dependencies: pnpm and the npm tools

The checkout installs with **pnpm 11.29.1**, from `pnpm-lock.yaml`, under the settings in
`pnpm-workspace.yaml`. npm stays where the work is npm's by nature:

| Tool | What it does in this repository |
|---|---|
| pnpm | installs the checkout (`pnpm install --frozen-lockfile`), adds and bumps root dependencies, runs the `package.json` scripts (`pnpm test`, `pnpm run <script>`) |
| npm | writes the agent SDK pin locks under `server/agent-sdks/*` (`scripts/agent-sdk-lock.mjs`), fills the test SDK folder (`pnpm run test:sdks` runs `npm ci` from those locks), packs the release (`pnpm run pack:release` packs with npm 11), and runs in the npm-policy tests (`pnpm run test:npm-policy`) |

**Users see none of this.** Everything on their side runs the npm that comes with Node, as
before: the oar.sh installers, `npm install -g @oar-sh/oar`, `oar update` and the Update button,
`oar uninstall`, `oar build-native`, the on-demand SDK store (`npm ci` from `pin-lock.json`) and
the provider CLI installs. The release tarball carries no `pnpm-lock.yaml`; its
`npm-shrinkwrap.json` is written from it (see [What a global install gets](#what-a-global-install-gets)).

There is no `package-lock.json`. It is gitignored, `server/pnpm-workspace.test.mjs` fails when one
is on disk or tracked, and the pre-push hook refuses a commit that has one beside
`pnpm-lock.yaml`. An `npm install` or `npm ci` in the checkout by habit writes one, and an npm
`node_modules` over pnpm's: delete both (`rm package-lock.json`, `rm -r node_modules`) and run
`pnpm install --frozen-lockfile`.

### Getting pnpm

`packageManager` in `package.json` pins pnpm by version and by the sha512 of its registry tarball
(`server/pnpm-workspace.test.mjs` holds it). Install exactly that version, without scripts:

```sh
npm install -g pnpm@11.29.1 --ignore-scripts
pnpm --version   # 11.29.1
```

Where nothing may be installed globally, put pnpm into the checkout's gitignored `.tools/` folder
and run it from there:

```sh
npm install --prefix .tools/pnpm --ignore-scripts --no-save pnpm@11.29.1
.tools/pnpm/node_modules/.bin/pnpm --version   # 11.29.1
.tools/pnpm/node_modules/.bin/pnpm install --frozen-lockfile
```

CI (`.github/workflows/unit.yml`, `e2e.yml`) fetches the pnpm 11.29.1 tarball from
registry.npmjs.org on every run, refuses it unless its sha512 is the one `packageManager` names,
and installs that local file with `npm install -g --prefix <fresh temp folder> --ignore-scripts`.
It needs no exclude flag: npm reads no publish time from a local file, so the age rule does not
apply. Before the first `pnpm` runs, the step checks that the prefix holds the pnpm package and
its own bin links alone, that every link resolves into the package, and that the package matches
the tarball's files (`scripts/ci-pnpm-bootstrap.test.mjs` holds that order); then
`pnpm --version` and `pnpm install --frozen-lockfile --store-dir "$RUNNER_TOOL_CACHE/pnpm-store"`.

pnpm keeps one content-addressed store per drive and hard-links the packages into each checkout's
`node_modules/.pnpm`, so a second worktree copies nothing. `node_modules/<name>` are links into
`node_modules/.pnpm` (junctions on Windows). Never run an install through a `node_modules` that is
itself a link to another checkout's.

### The pnpm settings

`pnpm-workspace.yaml` holds the same policy for pnpm that `.npmrc` holds for npm, and
`server/pnpm-workspace.test.mjs` holds every line of it:

```yaml
minimumReleaseAge: 30240           # 21 days, in minutes: no version published less than 21 days ago
minimumReleaseAgeExclude: []      # dated exceptions, see below
trustPolicy: no-downgrade          # no version with weaker publish evidence than an earlier one
blockExoticSubdeps: true           # no dependency of a dependency from git or a tarball URL
ignoreScripts: true                # no install script runs
strictDepBuilds: true              # a package that wants a build and is not in allowBuilds fails the install
dangerouslyAllowAllBuilds: false
allowBuilds: { better-sqlite3: false, fsevents: false }   # every package that wants a build, each false
saveExact: true                    # pnpm add writes exact versions
updateNotifier: false
overrides: { source-map-js: 1.2.2 }
```

- **Adding or upgrading a dependency to a version under 21 days old fails, on purpose.** Most
  compromised releases are found and pulled within days; wait until the version is 21 days old.
  For a fix that cannot wait, see [An urgent fix younger than 21 days](#an-urgent-fix-younger-than-21-days);
  never loosen the settings.
- **Every version is exact**: `dependencies` and `devDependencies` name the version the lock
  holds, no `^` or `~` (`server/npm-dependency-pins.test.mjs`). Add one with
  `pnpm add -E <pkg>@<version>` (`-D` for a devDependency).
- **Every lock entry resolves by its integrity alone.** `pnpm-lock.yaml` stores no registry URL:
  an entry with a tarball URL, a git repository or a folder fails, and so does a patched package
  (`patchedDependencies`) (`server/npm-install-scripts.test.mjs`, `server/pnpm-workspace.test.mjs`).
  The trust check fetches every package from registry.npmjs.org, and the shrinkwrap names that
  registry's tarball URL for each.
- **No package is built.** `allowBuilds` names exactly the installed packages with an install
  script or a `binding.gyp`, each `false`; the test reads the installed manifests, as the lock does
  not mark them. better-sqlite3 13 ships prebuilt binaries and says `"gypfile": false`; the
  shrinkwrap converter writes that key into the shipped `npm-shrinkwrap.json`
  (`server/npm-install-scripts.test.mjs`).
- `ignoreScripts` still lets `pnpm test` and `pnpm run <script>` run that script; the package has
  no pre- or post-scripts.

### npm 11.17 or newer for the npm tools

The repository's `.npmrc` (npm never packs one, so it does not reach users) applies to every npm
command run in the checkout:

```ini
min-release-age=21   # npm install / npm update pick no version published less than 21 days ago
allow-git=none       # no dependency from a git URL
allow-remote=none    # no dependency from a tarball URL; only the registry
ignore-scripts=true  # no dependency's install script runs
```

`server/npm-dependency-pins.test.mjs` holds it to these four lines; pnpm reads none of them. npm
applies all four from 11.15.0 on (`allow-git` arrived in 11.9.0, `min-release-age` in 11.10.0,
`allow-remote` in 11.14.0, and 11.15.0 fixed `allow-remote=none`); an older npm ignores them, 11.2
to 11.14 with a warning about an unknown project config. `--min-release-age-exclude` needs
11.17.0. **Use npm 11.17.0 or newer, below 12, for contributor work.** Nothing checks it when you
run a script: only `scripts/pack-release.mjs` refuses another npm (it needs 11.17.0 or newer and
below 12, which never packs a shrinkwrap), and `scripts/agent-sdk-lock.mjs` refuses one below
11.15.0 (11.17.0 with an exclude). The age rule applies when npm resolves versions, for the SDK
pin locks; `npm ci` installs a lock as it is.

The agent SDKs are not in the root package, but the same rule chooses their versions:
`scripts/agent-sdk-lock.mjs` copies the repository `.npmrc` into the folder where npm writes a
pins lock, so a pin under 21 days old needs the npm exclude below for each package you bump (step
2 of [Agent SDKs on demand](#agent-sdks-on-demand)).

### An urgent fix younger than 21 days

When a dependency needs a fix that is not 21 days old yet (a security release, say), let that
one exact version through, and say in the commit why it could not wait.

**A root dependency (pnpm).** Add one exact `name@version` entry with its publish time to
`minimumReleaseAgeExclude` in `pnpm-workspace.yaml`, then add the version:

```yaml
minimumReleaseAgeExclude:
  - <pkg>@<version>  # published <ISO time from: npm view <pkg> time --json>
```

```sh
pnpm add -E <pkg>@<version>
```

The entry takes an exact version only, so a dependency the fix brings that is younger than 21 days
needs an entry of its own. `server/pnpm-workspace.test.mjs` requires each entry to be exact, to name
a version the lock holds (or `packageManager`'s pnpm), and to carry its `# published` time, and it
fails once the entry is 21 days old: remove it then. The lock keeps the version.

**An agent SDK pin (npm).** Name the package on the pins lock command:

```sh
node scripts/agent-sdk-lock.mjs claude --min-release-age-exclude=@anthropic-ai/claude-agent-sdk
```

`.npmrc` stays as it is, and only the named package skips the age rule: a dependency it brings
still follows it, so npm takes the newest version in that dependency's range that is 21 days old,
and fails only when no version in the range is. If the fix needs a younger one, read it and name
it with a second `--min-release-age-exclude=<dep>`. The lock then holds the version, so `npm ci`
installs it. `min-release-age-exclude` needs npm 11.17.0 or newer (npm 11.15 and 11.16 apply the
age rule but know no exclude and refuse the version). The recipe is tested, offline against a
registry on 127.0.0.1, by `tests/npm-policy/release-age-override.test.mjs`
(`OAR_TEST_NPM_CLI=<path to npm-cli.js>` picks the npm it runs):
`node --test tests/npm-policy/release-age-override.test.mjs`.

### The trust-downgrade check

`pnpm run check:trust` (`scripts/npm-trust-check.mjs`) reads `pnpm-lock.yaml` and
`server/agent-sdks/*/pin-lock.json` and, for every package resolved from registry.npmjs.org (in
`pnpm-lock.yaml` every entry), the registry's full document of that package (one fetch each). It
refuses a locked version whose publish
evidence is weaker than that of any version published before it: a staged publish (an approver),
then a trusted publisher with a provenance attestation, then a provenance attestation, then none. A
package that publishes from CI and then gets a release published by hand is what a stolen maintainer
token looks like. Earlier means earlier by publish time, not by semver; a stable version is compared
with stable versions only. The rules are pnpm's `trustPolicy: no-downgrade` (the script names the
source it follows), which pnpm applies itself when it resolves; the script checks the whole lock
again, and the SDK pin locks pnpm never sees.

- **Run it by hand after any `pnpm add`, `pnpm update` or `pnpm install` that changed
  `pnpm-lock.yaml`.** `scripts/agent-sdk-lock.mjs` and `scripts/pack-release.mjs` run it themselves
  (see below). It needs the network, so it is not part of `pnpm test`; its own unit test
  (`scripts/npm-trust-check.test.mjs`) is offline. `node scripts/npm-trust-check.mjs <lock>...`
  checks named lockfiles, `--ref <commit>` a commit's locks.
- It prints one line per problem and exits 1 on a downgrade or when a registry document cannot be
  read: it fails closed. So does a pin lock that is not lockfileVersion 2 or 3, a `pnpm-lock.yaml`
  the reader does not know (not lockfileVersion 9.0, an unknown key, a patch), an entry (other than
  a link or a bundled one) that does not come from registry.npmjs.org, a publish time that is not a
  date, and a run that checked no version. One limit of 3 minutes holds for the whole run, and
  after the first network failure no new fetch starts, so a release fails within minutes when the
  registry hangs. Two points are stricter than pnpm: a junk publish time of the locked version
  fails (pnpm compares it as no date), and prereleases are read in semver's loose grammar, as pnpm
  does (`1.0.0beta1` is one). Behind a proxy, set `NODE_USE_ENV_PROXY=1` (Node's `fetch` uses no proxy
  otherwise).
- **A finding is resolved first**: lock an older or newer version that is not a downgrade. Only when
  the drop is explained (a maintainer left CI publishing, say, and the release was checked) add it to
  `scripts/npm-trust-exceptions.json`:
  `[{ "package": "<name>@<version>", "reason": "<why it is fine>" }]`. Say why in the commit, as
  for the release-age override. The check reports an entry that skips nothing any more; remove it.

### What a global install gets

`npm install -g @oar-sh/oar` (the oar.sh installers, `oar update`) reads no project `.npmrc` and
no `pnpm-workspace.yaml`: neither file is in the package, and a global install reads only the
user's and npm's own config. None of the rules above applies there. What holds there:

- **The exact pins** of `dependencies` in `package.json`: every install gets the versions a release
  was tested with, on any npm.
- **The shrinkwrap of the release tarball.** npm never packs a lockfile of the checkout. A release
  is packed with `pnpm run pack:release` (`scripts/pack-release.mjs`): it packs the committed tree
  of `HEAD` with an `npm-shrinkwrap.json` it writes from that tree's `pnpm-lock.yaml`
  (`scripts/pnpm-lock.mjs` converts it: the runtime part only, no devDependency, nothing per
  platform, every `resolved` the registry.npmjs.org tarball, better-sqlite3's `"gypfile": false`
  written, and a self-check that every dependency resolves by Node's lookup to the version the lock
  names), and prints the tarball's path; publish exactly that file (`npm publish <tarball>`; a
  release candidate, named X.Y.Z-rc.N, with `npm publish --tag rc <tarball>`, never under
  `latest`; see the Updates section of `server/README.md`). The
  checkout never holds an `npm-shrinkwrap.json` (`scripts/pack-release.test.mjs`), and no install
  runs a script for it. npm 11 installs the published package's whole tree from it, dependencies
  of dependencies included. **npm 12 ignores a shrinkwrap inside a package** and never packs one
  either: pack the release with npm 11.17.0 or newer (`pack-release.mjs` refuses another npm and
  a tarball without the file; `OAR_PACK_NPM_CLI=<path to npm-cli.js>` picks the npm). On npm 12
  only the exact pins hold; the dependencies of dependencies resolve afresh at install time.
  `server/pnpm-workspace.test.mjs` checks that the shrinkwrap holds exactly the packages
  `pnpm list --prod` names.
- **The trust check runs before the pack.** `pack-release.mjs` runs
  [the trust-downgrade check](#the-trust-downgrade-check) on the packed commit's `pnpm-lock.yaml`
  and pin locks, with that commit's exceptions list, and prints its lines to stderr (stdout stays the
  tarball's path). On a downgrade, or when a registry document cannot be read, it packs nothing and
  exits 1. There is no switch to skip it: resolve the finding, or add an exception in a commit and
  pack that commit. Packing therefore needs registry.npmjs.org (`NODE_USE_ENV_PROXY=1` behind a
  proxy).
- `tests/npm-policy/packed-install.test.mjs` packs `HEAD` that way, serves it from a registry on
  127.0.0.1 with the `_hasShrinkwrap` flag registry.npmjs.org sets (everything else passed on to
  the configured registry), installs it with `npm i -g` into a temp prefix and checks the tree: on
  npm 11 exactly the shrinkwrap's runtime packages, on npm 12 the exact pins (the rest is printed);
  on both no install script declared or run, the `oar` bin linked, and better-sqlite3's prebuilt
  binary loads. It needs the registry, so it is not part of `pnpm test`; `OAR_TEST_NPM_CLI` picks
  the npm that installs: `pnpm run test:npm-policy`.
- `bundleDependencies`, the replacement npm 12's documentation names, was measured and not
  adopted. Bundled, the 0.9.33 runtime tree (79 packages, none per platform, none with an install
  script) installs offline on npm 11 and npm 12 with nothing fetched or run, but takes the tarball
  from 4.2 MB to 17.4 MB (×4.2) and the unpacked package from 13.2 MB to 49.0 MB (×3.7);
  better-sqlite3 alone is 27.3 MB of it (prebuilt binaries for eight platforms, 16.9 MB, and the
  SQLite sources, 10.3 MB).

## Relay internals

Operator and developer detail moved here from the README.

### The pieces

1. **Web relay server** (`server/`): queueing, persistence, auth, browser UI, file browser,
   uploads, the OpenAI Image path, and the supervision of per-conversation session workers.
2. **Session workers** (`server/copilot-worker/`, `server/claude-worker/`, `server/cursor-worker/`,
   `server/grok-worker/`): one Node process per conversation that runs its turns through the
   Copilot SDK (worker kind `copilot-sdk`, for Copilot, OpenAI BYOK and OpenAI image sessions),
   the Claude Agent SDK, the Cursor Agent SDK, or the Grok CLI over ACP; all of them speak the same
   relay contracts. The DeepSeek worker
   (`server/deepseek-worker/`) is the Claude worker with its CLI pointed at DeepSeek, and the Claude
   API worker (`server/claude-api-worker/`) is the Claude worker billed to an API key the relay
   holds. The Claude Cloud worker
   (`server/claude-cloud-worker/`) speaks them too but runs no agent: it sends messages to a
   session in Anthropic's cloud and follows that session's event stream.

### The single server entry point

`server/server.js` is the only entry point, in every mode — manual runs, `oar`, the
systemd unit, Windows autostart, and the e2e runner all start it
(`pnpm start` is an alias for exactly `node server/server.js`).
Its role is chosen by argv, never by the environment:

- `node server/server.js` — the process stays attached to your terminal as a
  supervisor and runs the real server (`server-runtime.mjs`) in a worker child it
  marks with `--relay-runtime`. Exit code 75 relaunches the worker; any other
  non-zero exit is retried up to 3 times before the supervisor gives up. Under
  a systemd user service whose main process the supervisor is (`systemctl
  --user show -p MainPID`), exit 75 is handed to systemd instead
  (`reset-failed` + `restart --no-block`), so the next supervisor and runtime
  start from the code on disk; no SIGTERM within 30 s, or a failing
  systemctl, relaunches the worker as above.
- `node server/server.js --supervised` — runs the server in this process and
  exits 75 on restart, leaving restarts to whoever spawned it. Nothing in OAR
  starts the server this way any more (its one caller was the removed Copilot CLI
  extension).

Role flags travel on argv because the server's environment is inherited by tmux
worker sessions and by the Copilot CLI it launches — an env-based flag would be
read by unrelated servers started further down that tree.

### Runtime ownership

The server launches each conversation's worker itself, so a plain `node server/server.js` —
`oar start`, `pnpm start`, the systemd unit, Windows autostart — serves every runtime. Copilot,
OpenAI BYOK and OpenAI image sessions run on Copilot SDK workers (`server/copilot-worker/`) like
every other provider's sessions on their workers; there is no engine to choose.

### Single runtime owner rule

Run only one relay per checkout or install. It launches a session worker per conversation
(`github`/`openai` turns run on Copilot SDK workers), and each worker takes its turns over the
worker socket. There is no other mode: the hand-started standalone poller (`server/relay.mjs`) is
gone.

On Windows, **Settings → Autostart (Windows)** can add a per-user Startup entry (*At sign-in*) that opens a visible terminal at sign-in and runs the installed `node server\server.js` path, or a boot-triggered scheduled task (*At system startup*). Either starts only the web relay server, with the config, data and log folders `oar start` uses (`resolveRelayStateDirs` in `server/services/oar-state-layout.mjs`). Before Node starts, both wait up to 5 minutes in all for `%TEMP%` and the drive of the data folder, and log a wait that runs out (`autostartWaitLines`). Once it runs, the relay brings an entry or launcher an earlier version generated for the install up to date: one without the data and log folders, without the wait, or with the Node line that dropped Node's exit code (`buildEarlierWindowsAutostartScripts`, `buildEarlierBootLauncherScripts`); one edited by hand is left alone. Every generated launcher jumps over a line of blanks that reaches past the end of the file it replaced (at least 4 KB, for a cmd of an earlier entry still running when autostart is switched off and on), and its Node line (`& exit`, which hands on Node's exit code) ends the script, so it can be rewritten while a cmd.exe still runs the earlier one (`buildLauncherFile` in `server/services/windows-autostart-service.mjs`). The relay then launches each conversation's worker itself. Turning the setting off removes the OAR Startup entry.

### Manual relay control

Do not restart the relay by killing processes; use `POST /api/relay/shutdown` instead.

- `POST /api/relay/shutdown` without `restart` queues a normal relay shutdown.
- `POST /api/relay/shutdown` with `restart: true` queues an intentional self-restart.
- Requests require relay auth (the token); they are not limited to localhost, the browser app sends them from anywhere it is signed in.
- The relay waits until the queue is idle before acting; this endpoint does not interrupt an in-flight turn.
- `/api/status` exposes the queued relay exit state as `relayShutdown` so the UI/logs can distinguish idle, queued, and shutting-down restart/shutdown flows.
- Restart ownership follows the argv role, so exactly one supervisor acts on exit code 75:
  - `node server/server.js` — the attached supervisor respawns its worker child in the same terminal session
  - `node server/server.js --supervised` — the server exits 75 and whoever spawned it relaunches it (nothing in OAR does)

The web UI's **🌄 Restart web relay**, `oar stop`, `oar restart`, `oar update` and `oar setup` (after a changed token, port or access) use the same endpoint. The runtime a supervisor starts after a restart reads the config file again, so a new port or token applies; `oar` asks on the port and with the token the relay runs with, then waits for an answer on the new ones.

### Global npm command from a checkout

You can install a checkout locally and get a global `oar` command without publishing:

```powershell
npm link
# or
npm install -g .
```

The commands (`oar help`) are described in the README; in a checkout `oar setup`, `oar stop`, `oar restart`, `oar status` and `oar url` work on `server/config.json`, and `oar start` refuses unless the checkout runs as a service (start it with `pnpm start`, or see the next paragraph).

To run a checkout as a systemd user service (Linux), run `node bin/oar.js service install` from a login shell of your own in the checkout (its `PATH` goes into the unit). The unit runs `node <checkout>/server/server.js` with the checkout as its working directory and no `COPILOT_WEB_RELAY_*` paths, so the relay finds `server/config.json`, its data and `server/logs` as with `pnpm start`; `node bin/oar.js start|stop|restart|status` then go through it, and without the unit `node bin/oar.js start` refuses. A relay running in a terminal is asked to stop first. Under the unit a restart is a deploy for the supervisor too: `git pull` and `pnpm install --frozen-lockfile`, then a restart from the web UI or `node bin/oar.js restart` (it waits for running turns) starts the new code, `server.js` included. A worktree is a checkout of its own: its install finds the main checkout's unit as another install's and leaves it, unless `--replace`. A hand-made unit (no OAR marker) is the checkout's service only when its `ExecStart` runs `<checkout>/server/server.js` by its full path; one that only has the checkout as its `WorkingDirectory` (`npm start`, `pnpm start`, `node server/server.js`) is kept as it is and not used by `start|stop|restart`: `node bin/oar.js service install --replace` puts OAR's unit in its place, keeping a copy.

Relay server output is written to a logfile under `server/logs` for git checkouts, or `~/.oar/logs` (`%APPDATA%\oar\logs`) for global installs, unless `COPILOT_WEB_RELAY_LOG_DIR` is set.

If you want custom token/tunnel settings from a specific `server/config.json`, point `COPILOT_WEB_RELAY_CONFIG` at that file before launching. A plain `npm install -g .` does not bundle the repo-local gitignored config file.

Manual relay shutdowns are queued via `POST /api/relay/shutdown` and only take effect after the current turn goes idle, so they are not a way to interrupt a turn in progress.

### The extension wrapper of earlier versions

Earlier versions wrote a user-global Copilot CLI extension wrapper,
`~/.copilot/extensions/web-relay/extension.mjs` (`%USERPROFILE%\.copilot\...` on Windows,
`COPILOT_CONFIG_HOME` in place of `~/.copilot`), that loaded the repository's extension. Nothing
writes it any more. The relay removes it once at start (log: `removed the Copilot CLI extension
wrapper of an earlier version: <path>`), and so does `oar update`, when it is the generated file and
the extension it loads is gone; a file edited by hand stays (`removeGeneratedCopilotWrapper` in
`server/services/oar-cli-helpers.mjs`). `oar uninstall` still removes a generated one.

### The database file and its backups

**The name.** A database made from nothing is `oar.db` (with `oar.db-wal` and `oar.db-shm`). An
install from before 0.9.20 runs on `copilot.db` until its owner renames it by hand, with the relay
stopped; the relay never renames a database it runs on. `server/services/database-file.mjs` is the
only code that spells either name: `resolveDatabaseFile` picks `oar.db`, else `copilot.db`, else a
new `oar.db` (read only, it never opens or creates a file), and doctor and About show the full path
of the file in use. `server/services/database-file-scan.test.mjs` fails on a `copilot.db` literal
anywhere else in `server/`, `bin/`, `shared/` or `scripts/` code: a path built by hand would create an
empty database under the old name.

**Both names in one folder** (after a downgrade that skipped the rename back, or a stray file) are
settled at start, under the lock and before the earlier-database adoption (`settleDatabaseFile`).
Both are read through copies. A `copilot.db` that is not newer (the `newerOf` stamps), is empty, or
holds only what a start writes (`STARTUP_SETTING_KEYS` and `STARTUP_TABLES`: an earlier version
started on the folder and nothing was done there) is checkpointed and renamed to
`copilot.db.older-<time>`, the `-wal`/`-shm` first and the main file last; it is never deleted. A newer
one, each newer in some table, or a failed check stops the start (exit 78) with both files named
and nothing changed. A settings key that a start of an earlier version writes goes into
`STARTUP_SETTING_KEYS` deliberately; any other key makes the start refuse. A database that moves
(the earlier-database adoption, the install-time rescue, `oar setup --migrate-from`) keeps its own
name; into a folder that has one already, it takes that one's name. An `oar.db-wal` or `-shm`
without `oar.db` stops the start (`checkDatabaseFile`), whatever name the relay runs on: SQLite
replays a -wal into any main file of its name, so a later rename to `oar.db` would lose the rows
written since. A stray `copilot.db-wal` is only warned about.

**Scripts.** Every migration run by hand (`node server/migrations/00NN-*.mjs [path/to/oar.db]`)
and `pnpm run deepseek:import` find the database the same way:

```js
import { cliDbPath } from '../services/database-file.mjs';
// in `if (isMain)`, inside the try:
const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
```

The given path, which must be a database file, else the one in `server/data`; never a new empty
file. A new migration does the same; the scan test checks every one.

**Backups** (`server/services/db-backup-service.mjs`). At the first start of a new version (in a
checkout: a new commit), between opening the database and `applySchema`, and on `oar backup`. The
name is `oar-<version>-<YYYYMMDD-HHMMSS>-<reason>.db` (UTC; the version of the data, the one to go
back to), one self-contained file written with better-sqlite3's online `backup()` in one step, as
`.partial`, checked, made single-file (`journal_mode=DELETE`) and renamed. The folder is `backups/`
in the state root, `server/backups/` in a checkout (gitignored, not packed), or `dbBackups.dir`.
`db-backups.json` in the data folder lists what this relay wrote; rotation keeps `dbBackups.keep`
and deletes only files listed there, named by the pattern, in that folder and with the size they
had. Nothing else in the folder is counted, rotated or deleted. One backup of a database at a
time: `db-backup-progress.json` holds the writer's pid and its identity (start and boot id, checked
with the relay lock's `lockHolderMayRun`, so a pid reused after a crash or a reboot does not count).
`oar backup` refuses while that writer runs (`busy`, recorded in `lastResult`); a start waits for it
up to 15 minutes, with a `db-backup-wait.json` note that `oar start` reads so it leaves the relay
running, and then makes its own backup in any case (beside the other writer if it still runs: two
writers never share a name or a temp file); a start removes a progress file whose writer no longer
runs. A `.partial` (named in the manifest with its writer's pid
before the copy starts) is removed only once that pid is dead. The app setting `db_last_run`
(`{ version, commit, at }`) says which version ran last; it is written after a skip or a failure
too, so a crash loop never repeats the copy.

Open a backup only read-only: `sqlite3 'file:<backup>?immutable=1'`, or
`new Database(file, { readonly: true })`. A read-write open makes `-wal`/`-shm` beside it and can
change it. Never copy a live database's main file alone; `oar backup` copies it safely while the
relay runs.

### Agent SDKs on demand

The Claude Agent SDK, the Cursor SDK and, on Windows, koffi are not dependencies of the package.
The relay installs them on demand (the user's side is in
[Agent SDKs](docs/install.md#agent-sdks)).

**Pins.** `server/agent-sdks/<sdk>/` (`claude`, `cursor`, `koffi`) is the only place a version is
chosen. Each folder holds a private manifest `pin.json` with exact versions (Claude: the SDK and
its peers `@anthropic-ai/sdk`, `@modelcontextprotocol/sdk` and `zod`; Cursor: the SDK and `zod`;
koffi alone), the lockfile `pin-lock.json` that `npm ci` installs from, listing every platform's
optional packages, and the entry files (`entry.mjs`, Cursor's `entry-sqlite.mjs`, koffi's
`entry.cjs`). The two are npm's `package.json` and `package-lock.json` under other names
(`AGENT_SDK_PIN_FILES` in `agent-sdk-paths.mjs`): package scanners read every `package.json` in
the tarball and would list the SDKs as OAR's dependencies. The store and
`scripts/agent-sdk-lock.mjs` hand them to npm under the npm names, and the folder hash covers the
npm names, so the rename changed no installed folder. `server/npm-pack-guard.test.mjs` fails on
any `package.json` in the tarball but the root one. A loader imports the entry by path, and its
bare imports resolve from the installed folder's own `node_modules`: no `NODE_PATH`, no exports
map to read.

**Store** (`server/services/agent-sdk-store.mjs`, layout in `agent-sdk-paths.mjs`). One folder per
SDK, version and platform: `<state root>/sdks/<sdk>/<version>-<hash8>/`, or under `OAR_SDK_DIR`.
The hash covers the pins folder's files and the platform. An install copies the pins into a
`.partial-<hex>` folder (`pin.json` and `pin-lock.json` as `package.json` and
`package-lock.json`), runs `npm ci --ignore-scripts` there (every SDK, koffi included: koffi's
binary comes from its prebuilt optional package `@koromix/koffi-win32-<arch>`, which needs no
script) with the npm next to this Node, checks the files, writes the marker `oar-sdk.json` (the files and their
sizes) last and renames the folder into place. Only the marker decides ready. A `.store.lock` per
SDK serialises installs and clean-ups across relays, checkouts and `oar sdk install` sharing the
folder; every process that uses a folder leaves a lease in `.leases/`, and the clean-up keeps the
pinned folder, the newest other one and every leased one. The last failure is kept in the settings
row `agent_sdk_status`; network failures are retried after 1, 5 and 15 minutes. An install's
progress (npm output with `--loglevel=http`, bytes growing in its folder or in npm's `_cacache/tmp`)
is checked every 15 s; 5 minutes without any stops npm and counts as a network failure
(`installStallMs`). The hard cap is 2 hours (`installTimeoutMs`), about 0.4 Mbit/s for the Claude
SDK.

**Loader** (`server/agent-sdk-loader.mjs`, `loadAgentSdk(sdk, { entry })`). In order:
`OAR_AGENT_SDK_DIR_<SDK>` (the folder the relay launched the worker with, kept for the worker's
life), then in a git checkout a copy hand-installed in its `node_modules`, then in the relay the
store's ready folder, then in a checkout's tests (any process of a checkout but the relay) the
test SDK folder; otherwise `AgentSdkMissingError`, which names `pnpm run test:sdks` in a checkout. The launch gate in `server-runtime.mjs`
(`agentSdkDirForLaunch`) maps claude, claude-api and deepseek workers to `claude` and cursor
workers to `cursor`, and passes the folder on. A missing SDK never holds the request: the chat
opens at once with the worker launch note *Installing the … SDK*, the turn stays queued, and the
end of the install delivers it; a failed install puts the cause in the note and keeps the turn
queued until a later install (Retry in Settings, or the automatic retry) succeeds. The relay's lock check loads koffi through
`relay-singleton-guard.mjs`; without it a lock whose holder's start is unknown is stale on Windows
when it was written before the last boot or its pid runs a program other than Node.

**A checkout.** The root `package.json` names no package of a pins folder
(`server/agent-sdk-pins.test.mjs` holds that), so `pnpm install` installs no SDK.

- *A relay started from a checkout* uses the store exactly as an install does: the reconcile at
  start installs the SDKs of the providers in use into `~/.oar/sdks` or `%APPDATA%\oar\sdks`
  (shared with a global install on the same machine, unless `OAR_STATE_ROOT` or `OAR_SDK_DIR`
  names another folder), and `oar sdk install <sdk>` writes there.
- *The tests* (every other process of a checkout) load the SDKs from the test SDK folder, one
  per machine and user that every checkout shares: `oar/test-sdks/<sdk>/<version>-<hash8>/` in
  the user's cache folder (`$XDG_CACHE_HOME` or `~/.cache` on Linux, `~/Library/Caches` on
  macOS, `%LOCALAPPDATA%` on Windows), or the absolute folder `OAR_TEST_SDK_DIR` names (a CI
  runner's cache). A checkout's `.oar-test-sdks` of earlier fills is no longer read; delete it
  once no test uses it. `pnpm run test:sdks` (`scripts/test-sdks.mjs`) fills the folder: the
  store's own install (`npm ci --ignore-scripts` from `pin-lock.json`, marker, lock, leases)
  with `--prefer-offline`. Checkouts on the same pins share a folder; two fills at once take
  turns on the lock, a killed fill's partial folder goes at the next fill, and the clean-up
  after a fill keeps every folder a running test leases (test processes lease theirs). It
  fills `claude`, `cursor` and `openai`, and `koffi` on Windows; `--reinstall` forces fresh folders. It
  never touches the relay's store. A scratch relay a test starts gets the test folder
  as its `OAR_SDK_DIR` (`tests/relay-server-harness.mjs`); the boot test's scratch relay
  (`tests/helpers/scratch-relay-env.mjs`) keeps its store in its own state root. A unit test
  that reads a real process's identity points its own `OAR_SDK_DIR` at the test folder for
  that test (`tests/helpers/test-sdk-store.mjs`), so Windows finds koffi there.
  `pnpm test` first runs `scripts/check-test-sdks.mjs`, which downloads nothing and stops the run
  with the fill command when a folder is missing or from older pins.
- *A hand copy*: an SDK package installed by hand in the checkout's `node_modules` (to try a
  version before pinning it) wins over both; `oar doctor` shows it with its version against the
  pin, and the check prints a note when they differ. `OAR_AGENT_SDK_SOURCE=store` skips hand
  copies and the test folder: the process loads from the store only.

**Bumping an SDK** (or one of its peers, or koffi):

1. Edit the exact versions in `server/agent-sdks/<sdk>/pin.json`.
2. On Linux, run `node scripts/agent-sdk-lock.mjs <sdk>`. It refuses to run elsewhere: npm on
   Windows leaves the `libc` field out of the Linux entries it writes, and `npm ci` from such a
   lock installs the glibc and the musl build side by side. It writes `pin-lock.json` (npm runs on
   a copy named `package.json` in a temporary folder). It also refuses a lock that holds
   another version than `pin.json`, a zod below 4.6.6, a musl build without
   `"libc": ["musl"]`, or a package with an install script (koffi's lock: exactly koffi, whose
   script the install never runs; its binary comes from `@koromix/koffi-win32-<arch>`), and a
   lock entry that is not from registry.npmjs.org or has no sha512. npm runs with the repository
   `.npmrc` and must be 11.15.0 or newer, so a version under 21 days old is refused; for such a
   pin add `--min-release-age-exclude=<package>` (npm 11.17.0 or newer; see
   [An urgent fix younger than 21 days](#an-urgent-fix-younger-than-21-days)). Last, it runs
   [the trust-downgrade check](#the-trust-downgrade-check) on the new lock (network); on a finding
   it exits non-zero and the old `pin-lock.json` stays.
3. Run `pnpm run test:sdks`: the changed pins fill a new folder in the test SDK folder.
4. Read the new lock's platform entries: every Linux build names its `libc`, and a vendor that
   added or dropped a platform changes what *Not available on this platform* covers (update the
   platform table in `docs/install.md`).
5. Run `npm audit` on a copy under the npm names (npm reads no `pin.json`):
   `d=$(mktemp -d) && cp server/agent-sdks/<sdk>/pin.json "$d/package.json" && cp server/agent-sdks/<sdk>/pin-lock.json "$d/package-lock.json" && (cd "$d" && npm audit)`.
6. For the Claude SDK, run the proof scripts of [Claude API workers](#claude-api-workers) again.

The next relay start of a release with new pins installs them for the providers in use; a
changelog entry should say that the first chat after the update may wait for the download.

### API overview

Common routes:

- Browser/API: `/api/message`, `/api/conversations`, `/api/conversation/:id`, `/api/status`, `/api/models`, `/api/usage`, `/api/context/:conversationId`
- Settings: `/api/settings/openai`, `/api/settings/claude`, `/api/settings/claude-cloud`, `/api/settings/grok`, `/api/settings/cursor`, `/api/settings/deepseek`, `/api/settings/claude-api`, `/api/settings/copilot`, `/api/settings/turn-ceiling`, `/api/settings/windows-autostart`
- Relay control: `/api/relay/shutdown`, `/api/relay/pause`, `/api/relay/resume`
- Worker bridge: `/api/response`, `/api/activity`, `/api/stream`, `/api/thought`, `/api/heartbeat`; workers take their turns over the worker socket, and `GET /api/pending` serves only a process that names its session and plays that session's worker over HTTP (the e2e fake worker)
- Claude worker: `/api/claude-native-session`, `/api/claude-context-usage`, `/api/claude-plan-usage`, `/api/claude-api-usage`
- DeepSeek worker: the Claude worker's `/api/claude-native-session` and `/api/claude-context-usage`
- Claude API worker: the Claude worker's `/api/claude-native-session`, `/api/claude-context-usage` and `/api/claude-api-usage`
- Claude billing: `/api/conversation/:id/billing` (a Claude chat between the subscription and the API key)
- Claude Cloud worker: `/api/claude-cloud-session`, plus the Claude worker's `/api/claude-context-usage` and `/api/claude-plan-usage`
- Claude account auth: `/api/claude/auth/status`, `/api/claude/auth/login/start`, `/api/claude/auth/login/code`, `/api/claude/auth/login/cancel`, `/api/claude/auth/logout`
- Grok account auth: `/api/grok/auth/status`, `/api/grok/auth/login/start`, `/api/grok/auth/login/cancel`, `/api/grok/auth/logout`
- Provider CLI install: `/api/cli/status`, `/api/cli/install`, `/api/cli/install/cancel`
- Cursor worker: `/api/cursor-agent-id`, `/api/cursor-context-usage`, `/api/cursor-plan-usage`
- Questions: `/api/relay-question`, `/api/relay-question/:id`, `/api/relay-question/:id/answer`
- Sharing: `/api/conversation/:id/share`, `/api/conversation/:id/message/:messageId/share-visibility`, `/api/shared/:token`
- Pinned messages: `/api/conversation/:id/message/:messageId/pin`
- Session groups: `/api/conversation-groups` (POST: a group by hand), `/api/conversation-groups/:id` (PATCH: the name; DELETE: dissolve), `/api/conversation-groups/:id/archive`, `/api/conversation-groups/:id/stop`, `/api/conversation/:id/group` (PUT: move in; DELETE: move out). The list route carries `groupId`, `groupRole` and the page's `groups`, and never ends a page inside a group (`server/public/app/conversation-group-order.mjs`, shared with the sidebar); a session an agent creates here joins its creator's group at bootstrap (`server/repositories/conversation-group-repository.mjs`). Owner-only: a paired relay's request is refused, and the `relay_tool` tool only reads groups
- Images: `/api/openai/images/generate`, `/api/image-operations/:operationId/execute`, `/api/generated-image/:conversationId/:messageId/:imageId/content`
- File access: `/api/files/*`, `/api/files-preview/*`, `/api/repo/tree`, `/api/drives/*`
- Git: `/api/git/status`, `/api/git/diff`, `/api/git/pull`, `/api/git/remote` (the New Chat modal of a Claude Cloud chat)
- Previews: `/api/previews`, `/api/previews/:token` (publish a local dev server; see `docs/preview-servers.md`)
- Remote relays: `/api/relay/identity`, `/api/remote-relays`, `/api/remote-relays/:id`, `/api/remote-relays/:id/check`, `/api/remote-relays/pair`, `/api/settings/remote-relays`, `/api/settings/agent-sessions`; agent tool calls go through `/api/remote-relays/tool`, and workers read `/api/remote-relays/inflight` (`/api/remote-relays/summary` counts the remotes; no worker reads it: every session carries `relay_tool`), and `oar relays` reads `/api/remote-relays/local-list` (the `oar` command's token over loopback only). With agent sessions on, the relay itself is a target of the tool (its name, or `this`): the dispatcher (`server/services/remote-relay-dispatcher.mjs`) hands such a call to the loopback client (`server/services/remote-relay-loopback.mjs`), which runs it through the relay's own Express handler in-process, with the relay's token and the `x-oar-remote-*` headers. A session an agent creates here therefore goes through the same routes as one a paired relay creates (bootstrap, message, conversation, questions, cancel-turn, archive); the inbound switch does not apply to a loopback request, and it alone may store an origin with `local: true`
- Uploads: `/api/upload`, `/api/upload/:sha256/content`
- Chat bots: `/api/bots` (GET: the bots, never a token; POST: add one with `{ name, token }`, checked with Telegram's getMe), `/api/bots/:id` (PATCH: `{ name?, flags? }`, the four notice flags; DELETE: the bot, its token and its links), `/api/bots/:id/token` (POST: `{ token }`, a new token for the same bot, checked with getMe, links kept; write only), `/api/bots/:id/link-code` (POST: a single-use start code for `/start CODE`, 10 minutes), `/api/bots/:id/unlink-chat` (POST), `/api/bots/:id/restart-poll` (POST: poll a stopped bot again, the chat link kept; no token in or out), `/api/bots/:id/sessions/:conversationId` (POST: link a session, the bot's first link its default, 409 for an archived one; DELETE: unlink, also of an archived one; the oldest live link left becomes the default, else the oldest archived one), `/api/bots/:id/sessions/:conversationId/default` (POST: make a linked session the default, 409 `BOT_SESSION_ARCHIVED` for an archived one). Person-only. A bot in GET has `sessions`, `[{ conversationId, isDefault, archived }]`. An archived session keeps its links; while it is archived, `telegram-bot-outbound.mjs` sends nothing for it to the bots it is linked to (other bots go by their flags) and `telegram-bot-inbound.mjs` answers a plain message to it as the default, a reply to its message and `/use` on it (by number, or by a name no live session matches) with a short text and queues nothing. The bots are wired in `server/services/telegram-bot-wiring.mjs`; `server/services/telegram-bot-service.mjs` long-polls each bot (it stops on a 409 conflict or a refused token) and links the chat that sends the code. The e2e specs point a test relay's bots at a fake Telegram (`tests/fake-telegram-api.mjs`) with `tests/telegram-fake-preload.mjs`, the only writer of the wiring's `TELEGRAM_TEST_HOOK`; the wiring takes it only as a loopback http URL, and no env var or setting reaches it.
- Chat bots, webhook mode: `/api/bots/:id/mode` (POST: `{ mode: 'polling' | 'webhook' }`; person-only; webhook mode calls Telegram's setWebhook with the relay's public https address and a fresh random secret, polling calls deleteWebhook; a bot never polls and takes webhooks at once). `/api/telegram/:botId/webhook` (POST) is public by design (`TELEGRAM_WEBHOOK_API_ROUTES`): Telegram cannot send the relay's credentials, so it is fenced by `X-Telegram-Bot-Api-Secret-Token`, compared in constant time with that bot's stored SHA-256 of the secret (the secret itself is not kept, logged or shown). Every refusal is the same empty 401. Routes in `server/routes/telegram-webhook-routes.mjs`.

All authenticated routes accept either:

- `Authorization: Bearer <token>`
- auth cookie from prior login

For deeper implementation/API details, see [server/README.md](server/README.md#api-reference).

## Restarting the relay

Use this sequence when you need the running relay to pick up server changes.

1. Let running turns finish: the relay acts on a restart only once its queue is idle.
2. On Linux/macOS, optionally clear stale worker tmux sessions:

```bash
tmux ls
tmux kill-session -t <sdk-session-id>
```

3. Queue a relay restart through the authenticated localhost API:

```bash
CONFIG="${COPILOT_WEB_RELAY_CONFIG:-server/config.json}"
TOKEN=$(node -e "const fs=require('fs');const j=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));process.stdout.write(String(j.authToken||j.relayAuthToken||''));" "$CONFIG")

curl -sS \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -X POST http://127.0.0.1:3333/api/relay/shutdown \
  -d '{"reason":"manual-restart","requestedBy":"localhost-api","restart":true}'
```

### Verifying that a restart actually happened

The restart replaces only the `--relay-runtime` **child**; the supervisor keeps
its PID (it can be weeks old). Judging restart state from the wrong signal is a
recurring trap:

- `pgrep -af server/server.js` lists **both** processes. The one that restarts
  is `pgrep -f relay-runtime`; its start time is the true restart time:

  ```bash
  ps -o pid,lstart,etime -p "$(pgrep -f -- --relay-runtime)"
  ```

- Do **not** trust the `[relay] launched runtime pid=NNN` lines in
  `server/logs/server.log`: the log is heavily trimmed and PIDs wrap on
  long-uptime hosts, so the last launch line can name a PID that no longer
  matches the live child.
- A quick end-to-end health read after a restart: `GET /api/status`
  (`cliOnline`, queue counts) and `GET /api/model-variants` — its `source` /
  `refreshedAt` show whether boot-time Copilot model discovery ran on the new
  process (`server-discovery:boot`).
- **A restart is not a deploy for session workers.** Worker processes survive
  relay restarts by design (resume-across-restart; idle shutdown closes only
  their SDK runtime, never the process), so a live worker keeps executing the
  code it loaded at spawn. That holds for every restart the relay performs
  itself (exit 75, relaunched by `server.js`'s supervisor), and under the systemd user service also for its full restarts
  and stops (the handed-over exit 75, `oar stop`, `--now`, `systemctl --user
  stop|restart oar`): the unit has `KillMode=mixed`, which ends every process
  left in the service's cgroup, but the runtime starts its tmux and detached
  workers through `systemd-run --user --scope --collect --quiet --`, so they
  run in a `run-*.scope` of their own (`worker-scope.mjs`; probed once per
  runtime, a plain launch where systemd-run cannot work). A worker on a tmux
  server or in a process started before 0.9.20, inside the service, is
  stopped at its first full restart
  (`relay-restart-picture.mjs` describes the same). After changing worker-side code, recycle affected
  workers too — `POST /api/session-worker/<sdkSessionId>/kill` or
  `tmux kill-session -t <sdk-session-id>` — and compare
  `pgrep -af 'session-worker'` start times against the deploy time to find
  stale ones.

## Worker debugging

On Linux/macOS, session workers prefer detached `tmux` sessions when `tmux` is available. The tmux session name matches the SDK session id, which makes it easy to inspect a worker directly:

```bash
tmux attach -t <sdk-session-id>
```

### Worker logs

Every Node session worker (Claude, Claude Cloud, Cursor, Grok, Copilot SDK) appends its stdout and stderr to
`worker-<sdk-session-id>.log` in the relay's log directory (`COPILOT_WEB_RELAY_LOG_DIR`; `oar doctor`
prints it), across restarts of the worker. At each launch a file over 10 MB is moved to
`worker-<sdk-session-id>.log.1`, replacing the previous one.

- **Linux/macOS**: the launcher redirects the worker's output into the file (`>> file 2>&1` under
  tmux, an inherited descriptor without tmux).
- **Windows**: each worker runs in its own console window (relay log: `mode=console`), which keeps
  showing the output. The launcher passes the file in `COPILOT_WEB_RELAY_WORKER_LOG_FILE` and the
  worker copies what it writes into it (`shared/worker-runtime/worker-log-file.mjs`). The file is
  next to `server.log`: `%APPDATA%\oar\logs` for a global install, `server\logs` for a git
  checkout and for a relay started without the launcher. Not in the file on Windows: what Node prints natively (a V8 fatal error such as heap
  exhaustion, a module that fails to load at startup) and the output of a worker started by hand,
  which has no launcher to name the file; set the variable yourself to get one.

### Claude workers

Claude conversations run `server/claude-worker/claude-session-worker.mjs` as a plain Node process.
It uses the same tmux naming, so `tmux attach` shows the worker's own `[claude-worker …]` log lines
directly.

Prerequisite: the relay host must have a logged-in Claude Code CLI (`claude`). The relay stores no
API key; a turn that cannot authenticate replies with a system note saying so.

Run the worker manually against a live relay:

```bash
COPILOT_WEB_RELAY_WORKER_KIND=claude \
COPILOT_WORKSPACE_ROOT=/path/to/workspace \
CLAUDE_RELAY_MODEL=claude-sonnet-5 \
node server/claude-worker/claude-session-worker.mjs --session-id <sdk-session-id>
```

Useful overrides: `CLAUDE_CODE_EXECUTABLE` (explicit Claude Code binary),
`COPILOT_WEB_RELAY_CLAUDE_WORKER_PATH` (worker script location),
`COPILOT_WEB_RELAY_CONFIG` (relay config used to resolve the server URL and auth token).

The auto-compact window is spawn-only: the CLI reads `settings.autoCompactWindow` when it starts,
and a live `applyFlagSettings({ autoCompactWindow })` has no effect. A changed window is applied by
restarting the CLI process once (same session id) before the next turn-opening message, and only
when it is idle — no turn, open question, compaction or background agents/shells. Until then the
context payload reports why (`autoCompactWindowDeferred`: `'turn'`, `'background'` or `'next-message'`).

A running compaction is shown by a `pending` compaction entry on the row of the running turn, or on
the delivered message that waits for its turn. The boundary entry replaces it; a compaction that
ends without one, or whose boundary goes to another row, gets a `cancelled` entry. Known and left
as it is: a waiting message whose boundary is held for its turn reads "Compacting context…" from
the end of the compaction until that turn opens — normally milliseconds, longer only when the turn
start is delayed (API retries).

### DeepSeek workers

DeepSeek conversations run `server/deepseek-worker/deepseek-session-worker.mjs`. It is the Claude
worker (both entries run `claude-session-worker-main.mjs`) with a backend that points its Claude
Code CLI at DeepSeek's Anthropic-compatible endpoint (`deepseek-claude-backend.mjs`). Its log lines
read `[deepseek-worker …]`, under `tmux attach` and in `worker-<sdk-session-id>.log`.

- **What the relay hands it.** `applyDeepSeekProviderEnvironment` sets
  `COPILOT_WEB_RELAY_WORKER_KIND=deepseek`, `DEEPSEEK_RELAY_MODEL`, `DEEPSEEK_BASE_URL` (only when
  the settings change it) and `DEEPSEEK_CLAUDE_CONFIG_DIR` (`<data dir>/deepseek-claude`).
  `DEEPSEEK_API_KEY` is a secret of this kind alone: under tmux it comes through the owner-only
  secret file, and every other kind is started without it.
- **What the CLI gets.** The backend builds the CLI's environment from the worker's, without any
  `ANTHROPIC_*` variable, the host's `CLAUDE_CODE_OAUTH_TOKEN`, any `DEEPSEEK_*`, the relay's
  settings for its worker (`COPILOT_WEB_RELAY_*`, `COPILOT_ALLOW_ALL`, `SESSION_ID`, the other
  kinds' models, `OAR_*`: what the launcher hands a worker, which neither Claude Code nor the
  agent's commands read) or a host Claude Code session's variables
  (`shared/host-claude-session-env.mjs`). It then sets:
  - `ANTHROPIC_BASE_URL=<base URL>/anthropic` and `ANTHROPIC_AUTH_TOKEN` (the key);
  - `ANTHROPIC_DEFAULT_HAIKU_MODEL` and `ANTHROPIC_SMALL_FAST_MODEL`, `deepseek-flash`, for helper
    calls and sub-agents asked for as "haiku";
  - `ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL`,
    `ANTHROPIC_DEFAULT_FABLE_MODEL`, `CLAUDE_CODE_SUBAGENT_MODEL` and
    `CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL`: the session's model (with the suffix below), so every
    alias Claude Code resolves on its own, and every sub-agent, stays on it. Without the pins the
    CLI sends a Claude id, which DeepSeek serves by its own mapping (`claude-opus*` on V4 Pro,
    `claude-sonnet*` and `claude-haiku*` on Flash). `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` is not set,
    so "haiku" keeps the helper model. The pins are read at spawn, so a model switch respawns the
    CLI between turns like an effort change (`spawnKey`);
  - `CLAUDE_CONFIG_DIR` (the directory above, which holds no Claude login);
  - `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`;
  - `CLAUDE_CODE_EFFORT_LEVEL`.

  The model goes to the CLI with Claude Code's `[1m]` suffix (`deepseek-flash[1m]`), and comes back
  without it. A Claude id the CLI still names (a process spawned before the pins, in a usage report
  or a sub-agent's frames) is read as the DeepSeek model that served it (`deepseekServedModel` in
  `shared/deepseek-models.mjs`): the worker's report, the relay's booking
  (`recordDeepSeekUsageReport`) and the sub-agent badge all use DeepSeek's ids.
- **Effort.** DeepSeek's `low`/`high`/`max`, which the CLI sends as `output_config.effort` with
  adaptive thinking. It is a spawn-time setting, so a changed effort restarts the CLI between turns,
  on the same session (`backend-spawn` in the log, as for a model switch), as a changed compaction window does. There is
  no thinking-off level: Claude Code never sends `thinking: {type: disabled}` for a DeepSeek model
  (captured 2026-10-24), and DeepSeek thinks unless told not to, so a requested `none` runs as
  `low`.
- **Usage.** After each turn the worker posts the CLI's running token totals per model (cache hit,
  cache miss, output) with the CLI's session id to `POST /api/deepseek-plan-usage`
  (`claude-usage-totals.mjs`). A CLI resumed on a session starts from that session's earlier totals,
  so the relay diffs each report against the totals last reported for the session and books only the
  increase; a total below the checkpoint is a CLI counting from zero again, booked in full. Web
  searches go along as `requests`. They come from the same place as the tokens: the CLI's per-model
  `webSearchRequests`, which also counts the internal API request the WebSearch tool makes. That
  request never shows up in the message stream. Claude Code's WebFetch is no DeepSeek request: it
  reads the page on the relay host and has the helper model summarise it, booked as Flash tokens,
  and DeepSeek's API refuses a server-side fetch tool (422). `requests` still carries a fetch count
  from the API's `usage.server_tool_use` per streamed message (counted once per message id), for a
  fetch DeepSeek might report one day; so does a search where the tokens fall back to a turn's own
  usage. Known limit: in the first turn after
  a resume, a WebSearch tool call counts 0, because the stream misses its request and the restored
  total cannot be told apart from earlier turns. Claude Code's `total_cost_usd` is at
  Claude's prices and is not sent; the relay estimates the cost from `shared/deepseek-pricing.mjs`,
  searches (and a fetch, should DeepSeek ever report one) at $0.75 / ¥5 per 1,000 from 2026-10-31
  16:00 UTC until 2026-11-18 04:00 UTC (`chargedFrom` / `chargedUntil`); before and after that they
  cost nothing (migration 0083 takes the cost booked from 2026-11-19 on off again).
- **Left out.** No Claude plan usage and no Claude usage-limit reports. A refused request is
  explained in DeepSeek's terms: `deepseek-balance` (402), `deepseek-api-key` (401) and
  `deepseek-rate-limit` (429). Every failure of a DeepSeek chat prints as `relay.deepseek-<code>`
  (`failureCodePrefix`; any other refusal is `relay.deepseek-api-error`), never as Claude's
  `relay.claude-<code>`, and carries no Claude account advice. An image goes to the model inline only when the model takes images
  (`deepseek-flash`); otherwise it goes by its path.

The relay delivers these per conversation on every delivery: DeepSeek's attribution, the Claude tab's
background command limit, and the compaction window (400K unless the conversation pins one). The same
rule as for the other worker entries applies: never run the entry bare from an agent's shell (see
[Claude Cloud workers](#claude-cloud-workers)); `node --check` checks that it parses.

**Checking a running relay.** `scripts/deepseek-live-check.mjs --relay <url> --cwd <scratch folder>`
(token in `OAR_RELAY_TOKEN`) runs four short turns on `deepseek-flash`, on the key saved in the relay:
- a tool turn that writes and reads a file;
- a follow-up, which DeepSeek refuses with 400 when the tool turn's reasoning is not sent back;
- a turn at effort `low`;
- a switch to `deepseek-v4-pro` (`--switch-model none` skips it).

It then checks the context panel and deletes the chat. It costs real money on the DeepSeek account:
run it only with the account owner's go-ahead.

### Model bridge workers (OpenAI API, Gemini)

`openai-api` and `gemini` conversations run `server/model-bridge/bridge-session-worker.mjs`, the
Claude worker with its CLI pointed at a local Anthropic Messages server the worker runs itself
(`bridge-server.mjs`); a vendor adapter (registered in `adapters.mjs`) talks to the vendor.

- **What the relay hands it.** `applyModelBridgeProviderEnvironment` sets the kind, the key in
  `MODEL_BRIDGE_API_KEY` (a secret of these two kinds only) and the kind's own Claude Code folder
  under the data folder. Every `GOOGLE_*` and `OPENAI_*` variable is dropped at launch and again
  in the worker (the openai SDK reads `OPENAI_CUSTOM_HEADERS` and `OPENAI_LOG` with no option to
  override them). A provider switched off in Settings starts no worker.
- **The key stays in the worker.** The worker takes the key out of its environment before anything
  spawns. The CLI gets `ANTHROPIC_BASE_URL` (127.0.0.1, a random port) and a random per-worker
  token as `ANTHROPIC_AUTH_TOKEN`, never a vendor variable (`bridge-claude-backend.mjs`).
- **What the bridge accepts.** The token, a Host of its own loopback address, and a
  `x-claude-code-session-id`. Residual risk: the token is in the agent's shell environment, so a
  process the agent starts can call the bridge, and spend the vendor key, for as long as the worker
  runs. The key is not in the agent's environment (a process of the same user can still read the
  worker's own environment).
- **Reasoning state.** A vendor's reasoning state rides in the thinking block's `signature`
  (`signature-carriage.mjs`), with an owner-only sidecar per session that archive and delete remove.
  The sidecar keeps at most 5000 entries; its file is appended to and rewritten to that cap once
  as many lines again were appended, so on disk it holds up to about twice the cap.
- **The CLI switches** (`bridge-cli-env.mjs`: tool search, experimental betas, the tool set) are
  options of each adapter's `catalog.cliSwitches`. Re-run `scripts/model-bridge-cli-proof.mjs` on
  every SDK bump; it prints the CLI version, the routes and the beta flags. `--mode=openai` runs
  the real `openai-api` worker path (adapter, openai SDK, backend) against a fake Responses
  endpoint and prints the first call's size per lever variant.
- **OpenAI (`openai-api`).** `openai/` holds the Responses adapter: requests with `store: false`
  and the encrypted reasoning carried back through the signature, MCP tool names kept whole (an
  alias only for a name OpenAI refuses), hosted web search. It calls OpenAI through the openai SDK,
  installed on demand (`server/agent-sdks/openai`, `loadAgentSdk('openai')`), with every option
  named, no X-Stainless headers, no retries and an idle deadline. Its key is the Copilot-key OpenAI
  provider's (`openai_api_key`); its section sits in Settings → Providers → OpenAI API.
- **Gemini API (`gemini`).** `gemini/` holds the Gemini adapter on `@google/genai`, installed on
  demand (`server/agent-sdks/gemini`, `loadAgentSdk('gemini')`), only `models.*`, with the key,
  `vertexai: false`, `apiVersion: 'v1beta'` and the base URL always passed, no retries and an idle
  deadline; every `GEMINI_*` variable is dropped too. Thought signatures ride in the thinking
  block's signature with the part they came on (call, text or thought) and go back on exactly
  that part. Prices are `shared/model-bridge-pricing.mjs`'s dated Gemini rows (cost source
  `oar-gemini-table`). Its key is `gemini_api_key`, in the API key section of Settings → Providers
  → Gemini (below the Google AI plan). `scripts/gemini-live-check.mjs --relay <url> --cwd <scratch
  folder>` runs four turns on the key saved in a running relay.
- **Cost levers** (`bridge-levers.mjs`, stored per provider): sub-agent model, Explore/Plan agents,
  the short system prompt, the auto-compact cap, relay_tool and preview. `openai-api-backend.mjs`
  starts the backend with a named variant ("switches", "levers") for callers outside the worker.
- **Usage.** Every model call is booked with its own price (`usage-ledger.mjs`, the dated table in
  `shared/model-bridge-pricing.mjs` with the long-context step); the turn's cost goes into the
  token booking and the provider's card in Check Usage.

### OpenAI Codex workers

`server/openai-codex-worker/` drives the pinned `codex app-server` over JSON-RPC on stdio. OAR answers
every approval Codex asks for; the user is never asked per call.

- **Plan mode is enforced by OAR's command allow-list, not by Codex's sandbox.** A plan turn runs
  with sandbox `read-only` and approval policy `untrusted`, so Codex asks OAR about each command.
  A command OAR accepts under `untrusted` runs outside the sandbox (measured with 0.174.0). That
  makes `codex-plan-commands.mjs` the only boundary for every command that runs:
  - default-deny: read-only programs only;
  - a flag allow-list per program, checked after shell quote removal and with short-flag clusters
    split;
  - an unknown program or flag means decline.
  When you add a program or a flag there, add its bypass cases to `codex-plan-commands.test.mjs`.
- **Fail closed.** At start the worker runs Codex's sandbox self-test (`checkCodexSandbox` in `codex-launch.mjs`,
  `codex sandbox --` with a write probe). If it fails, or on Windows, a plan turn declines every
  command and says so once in the chat. The self-test only guards commands Codex runs without
  asking OAR; it is no guard for the ones OAR accepts.
- **Cost.** Calls are metered at OAR's loopback Responses tap and priced with the OpenAI API table
  (cost source `oar-bridge-table`, the same prices as `openai-api` chats). A model the table does
  not know is booked as cost unknown.
- **Where it lives.** `server/openai-codex/` is the relay side: binary checks (`codex-binary.mjs`),
  paths, the `config.toml` OAR writes for each start (`codex-config.mjs`), Codex's environment,
  the launch and the Settings state. `server/openai-codex-worker/` is the worker: the JSON-RPC
  client, the turn runner, approvals, the plan-mode allow-list, lingering background work, usage
  and errors. `shared/openai-codex.mjs` holds the pin and the sha256 allow-list, per platform.
  `server/agent-sdks/codex/` is the npm pin.
- **A Codex version bump** needs all of these, in one change:
  - the new pin and lockfile in `server/agent-sdks/codex/`;
  - the new sha256 rows in `shared/openai-codex.mjs`, one per supported platform, from the
    published packages;
  - a new protocol fixture (`node scripts/codex-schema-fixture.mjs --binary <bin/codex>`), diffed
    against the previous one;
  - the config keys re-checked against the new build (`app-server --strict-config
    --print-startup-config`; an unknown key stops Codex);
  - `node scripts/codex-fake-upstream-proof.mjs --store=<install>` passing every check, Stop
    included. It runs the real binary against a fake Responses endpoint on loopback, with a
    placeholder key, so it costs nothing;
  - `unshare -rn sh -c 'ip link set lo up && node scripts/codex-plan-account-proof.mjs --store=<install> --work=<dir>'`
    passing: the plan config loads under `--strict-config` and `account/read` without a sign-in
    answers `requiresOpenaiAuth: true`. No network, no sign-in, no account.
- **The ChatGPT plan's sign-in** (`codex-account.mjs`) lives in one plan home,
  `<dataDir>/openai-codex/plan/` (0700, `auth.json` 0600, Codex's own file store). It is the
  `CODEX_HOME` of the account host and of every plan chat, so a relay has one refresh token and
  never a copy. OAR never reads `auth.json`; it checks owner, type and mode, and deletes it when
  the sign-in ends (sign-out, a refresh refused for good). State copies leave the plan home out
  (`isCodexPrivatePath`). Nothing reads or writes `~/.codex`: every Codex OAR starts gets
  `CODEX_HOME`. Never log a user code, a sign-in link or a token: the account host's lines go
  through `scrubCodexAccountText`. Agents on the relay run as the same OS user and could read the
  file, the same exposure as Claude's own credentials; OAR does not advertise the path (agent
  shells drop `CODEX_*`).
- **Stop on a background row** goes through `thread/backgroundTerminals/terminate`. Never signal
  Codex's `processId`: it is Codex's terminal id, not an OS process id. The row counts as stopped
  only once Codex confirms.

### Antigravity (Google AI plan) workers

`gemini-plan` conversations run `server/gemini-plan-worker/gemini-plan-session-worker.mjs`, which
drives the user's own `agy acp` over ACP (JSON-RPC over stdio) with Grok's hand-written client
(`server/grok-worker/acp-client.mjs`, additive options only). agy runs its own agent loop and
tools; the worker maps its `session/update` frames to OAR's channels and answers its permission
requests. Its log lines read `[gemini-plan-worker …]`. The user guide is
[docs/providers.md](docs/providers.md#antigravity-google-ai-plan).

**Hard limits (Antigravity Additional Terms cl.6).** Every change keeps these:

- `agy` stays unmodified, and OAR spawns it. No gateway or base-URL redirect, no use as a raw completion endpoint for OAR's own loop; agy runs its own agent loop.
- OAuth tokens are never read or used outside agy (OAR never opens agy's token file or keyring entry, never copies HOME between machines).
- One owner and one login per relay; no pooling or sharing across users.
- OAR does not bundle or redistribute the agy binary. The user installs it; OAR finds it, checks its version against an allow-list, and runs a read-only pinned copy if possible.

**Where things are.**

- `shared/gemini-plan.mjs`: the provider id, the labels, the refusal codes (`GEMINI_PLAN_CODES`),
  Google's install links, the allow-list (`AGY_ALLOW_LIST`, `AGY_CPU_FLAGS`) and the
  telemetry-model rule (`geminiPlanModelNeedsTelemetry`). No Node imports.
- `server/gemini-plan/` (the host): `agy-binary.mjs` locates and verifies agy (owner and write
  permissions, executable, per-platform sha256, CPU flags on Linux; after spawn
  `agentInfo.version` and protocol 1) and makes the read-only pinned copy; `agy-args.mjs` is the
  only place agy's command line is built (`acp` always with `--disable-telemetry`; the forbidden
  flags and the `update`/`remote-control` subcommands can never be emitted, and `usage` only as
  exactly `usage --json` for the owner's **Check quota now** click);
  `agy-env.mjs` builds agy's environment from an allow-list (no `GEMINI_*`, `GOOGLE_*`, `AGY_*`,
  `CLOUDSDK_*`, `OAR_*`; `AGY_CLI_DISABLE_AUTO_UPDATE=true` always); `agy-paths.mjs` is the one
  place a path into the private home (`<data>/gemini-plan/home`, 0700 or an owner-only ACL) is
  joined; `agy-login-service.mjs` runs `agy acp --login` for Settings; `agy-acp-probe.mjs` is the
  sign-in check and sign-out over ACP; `agy-scrub.mjs` scrubs agy's output (codes, tokens, links);
  `gemini-plan-settings-service.mjs` and `gemini-plan-provider.mjs` are the relay's side.
- `server/gemini-plan-worker/` (the worker): `gemini-plan-agent.mjs` (one agy process: initialize,
  `session/new` or `session/load` with the replay dropped, mode and model switches, the
  telemetry-model refusal), `gemini-plan-turn-runner.mjs` (turns, steering by open-prompt count,
  cancel with a 15 s kill, `/compact`, frames outside a turn as a continuation turn),
  `gemini-plan-permissions.mjs` (tool kind × session tools × relay mode × step-only policy; one-shot
  options only), `gemini-plan-tools.mjs` (OAR's MCP server as one stdio entry; both agy tool-name
  shapes; image blocks behind `GEMINI_PLAN_ACCEPTS_IMAGES`), `gemini-plan-models.mjs` (the
  `<base>-<effort>` split). It reaches the host only through `agy-host-interface.mjs`.
- `gemini-plan-source-shape.test.mjs` pins that no worker module imports `fs`, builds agy
  arguments or environment of its own, or starts agy other than through the host's launch. Keep
  it that way: nothing under `server/gemini-plan*` opens, lists or copies anything in agy's data
  folder.

**Launch.** `session-worker-launch-service.mjs` starts the worker with
`COPILOT_WEB_RELAY_WORKER_KIND=gemini-plan`, `GEMINI_PLAN_RELAY_MODEL`, `GEMINI_PLAN_AGY_PATH`,
`GEMINI_PLAN_PIN_COPY` and the data folder (`gemini-plan-launch.mjs`). The worker verifies agy
itself before every spawn. OAR's MCP entry carries no relay credential: the MCP server derives
the conversation's token from the relay's secrets file, and a step-only session
(`OAR_MCP_STEP_ONLY=1`) uses the step token alone. The caller kind `gemini-plan` caps
`wait_seconds` at 150 (agy ends an MCP call after 180 s).

**Tests.** No real agy and no login in CI. `tests/fixtures/fake-agy-acp.mjs` answers from scripted
scenarios shaped like the recorded transcripts (`FAKE_AGY_SCENARIO`; the list is at the top of
the file), `fake-agy-login.mjs` plays the sign-in and `fake-agy-acp-probe.mjs` the status probe.
Fakes report made-up versions (9.9.9), never a listed one, so a listed build's CPU flags
(`AGY_CPU_FLAGS`) never depend on the test host.

**Cost at API prices.** The Google AI plan is billed flat; the tab still shows what each turn would
cost at Gemini API prices, as an estimate that is not charged. The relay prices each turn when it
books it (`server/services/gemini-plan-cost.mjs`) from the Gemini API rows of
`shared/model-bridge-pricing.mjs`, the row in force at the turn's time, with the effort suffix
taken off the model id. The figure has its own cost source (`oar-gemini-plan-estimate`), so it
never counts toward a charged total or the Gemini API spend cap. A model without a row is never
guessed: its tokens are booked as cost unknown and named as "without a price". Turn rows from
before this was added are priced once at start by an idempotent backfill. Upkeep: when a price
changes or a new agy version brings a model, add a new dated row; never edit an old one, since
past turns are priced by the row in force at their time. There is no automatic price check.

**Live checks.** What only a signed-in agy can show is in
[docs/gemini-plan-live-checklist.md](docs/gemini-plan-live-checklist.md). It runs on a test relay
after the owner signed in through Settings; no agent signs in or touches the account.

**Adding or retiring an agy version** (`AGY_ALLOW_LIST` in `shared/gemini-plan.mjs`). Exact
versions only, no ranges. Every new version goes through these steps, in this order:

1. Re-read Google's Antigravity Additional Terms, the FAQ and agy's CHANGELOG for that version,
   the models that need telemetry included (`geminiPlanModelNeedsTelemetry`). Wait until the
   release is at least 2 days old.
2. Record the hashes per platform: the sha256 of each official release asset (`archiveSha256`) and
   of the extracted binary (`binarySha256`). A platform OAR has not run keeps `null` and is refused.
   Note the CPU features the build needs (`AGY_CPU_FLAGS`).
3. Replay OAR's ACP fixtures against the new build: check its frames against the scenarios of
   `fake-agy-acp.mjs` and adjust the fake where agy changed (tool-name shapes, permission
   options, steer and cancel answers, replay on load).
4. Run the unauthenticated contract run in a scratch HOME: the update block, `acp --help` still
   lists `--disable-telemetry`, `agentInfo.version`, the hosts and paths agy touches watched. A
   signed-out run makes no network call by design, so its network window is short (the 1.6.4 run
   saw none); telemetry hosts show only in the signed-in check below.
5. Run the [live checklist](docs/gemini-plan-live-checklist.md) on a test relay with that build,
   the scratch-proxied telemetry host check included.
6. Only then add the entry, and retire the old version in the same change, together with its tests
   and docs mentions (`docs/install.md` names the listed version and platforms).

### Claude API workers

Claude API conversations run `server/claude-api-worker/claude-api-session-worker.mjs`. It is the
Claude worker (it runs `claude-session-worker-main.mjs` too) with a backend that runs Claude Code on
the Claude Console API key saved in Settings → Providers → Claude API (`claude-api-backend.mjs`).
Its log lines read `[claude-api-worker …]`, under `tmux attach` and in
`worker-<sdk-session-id>.log`. The chat is a Claude chat on another bill: the Claude tab's models,
efforts, thinking and images, and the host's Claude Code state folder. The full description is in
[server/README.md](server/README.md#claude-api-provider).

- **What the relay hands it.** `applyClaudeApiProviderEnvironment` sets
  `COPILOT_WEB_RELAY_WORKER_KIND=claude-api`, `CLAUDE_API_RELAY_MODEL` and `OAR_CLAUDE_API_KEY`.
  The key is a secret of this kind alone: under tmux it comes through the owner-only secret file,
  and every other kind is started without it. No worker of any kind is started with the host's
  `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`.
- **What the CLI gets.** The backend builds the CLI's environment from the worker's, without any
  `ANTHROPIC_*` variable, the host's `CLAUDE_CODE_OAUTH_TOKEN` and the other login variables, the
  provider switches (Bedrock, Vertex, Foundry and the others), a host's model and effort pins, the
  relay's settings for its worker (`OAR_*` included) or a host Claude Code session's variables.
  It then sets `ANTHROPIC_API_KEY` (the key) and `ANTHROPIC_BASE_URL` (`https://api.anthropic.com`).
  `CLAUDE_CONFIG_DIR` stays as the relay set it, so the chat shares `~/.claude` with Claude chats.
- **The flag settings.** The spawn's `--settings` (`claudeApiFlagSettings`) carries
  `disableAllHooks: true`, the base URL, an empty `ANTHROPIC_AUTH_TOKEN` and an empty
  `apiKeyHelper`, and no key: other users of the host can read the command line. The key and the
  routing and trust pins (`CLAUDE_CLI_PINNED_ENV`, shared with DeepSeek) go into the same layer over
  the CLI's stdin (`claudeApiLiveFlagSettings`), before the first message is released. This layer outranks
  the user's and the chat folder's settings, so their `env` or `apiKeyHelper` cannot swap the key
  or the endpoint. No hooks and no status line command run.
- **The key source check.** A turn whose `system/init` names any `apiKeySource` but
  `ANTHROPIC_API_KEY` is stopped (`claude-api-key-source`). The CLI sends its first request some 50
  to 90 ms after the init, so at most one model request may already be out on the other credential;
  the check limits it, it does not prevent it. A subscription turn of a Claude chat gets the reverse
  check: a key source (`ANTHROPIC_API_KEY`, `apiKeyHelper`, `/login managed key`) stops it
  (`subscription-key-source`).
- **Usage.** Both Claude workers post after every turn to `POST /api/claude-api-usage`: per CLI
  process (`runId`) its counts per model with Claude Code's cost estimate, and the session's totals.
  The relay books only turns on the key, by the posting worker's kind, per relay-local day
  (`claude-api-usage-service.mjs`). The Claude API card and the monthly cap read those days.
- **Left out.** No Claude plan usage, no Claude usage-limit reports and no usage-limit pause. A
  refused request is explained in the API's terms: `claude-api-credit`, `claude-api-spend-limit`,
  `claude-api-billing`, `claude-api-key` and `claude-api-rate-limit`. Every failure of a Claude API
  chat prints as `relay.claude-api-<code>`, never as Claude's `relay.claude-<code>`.

A Claude chat moves between the subscription and the key with
`POST /api/conversation/:id/billing`; the relay then swaps the worker between turns (see
[Billing switch](server/README.md#billing-switch)). The same rule as for the other worker entries
applies: never run the entry bare from an agent's shell (see
[Claude Cloud workers](#claude-cloud-workers)); `node --check` checks that it parses.

**Proving the spawn.** Two scripts run the bundled CLI against a fake API on the loopback interface,
with placeholder keys only; they cost nothing:
- `nice -n 19 node scripts/claude-api-cli-proof.mjs` sets wrong endpoints, keys, key helpers,
  proxies, TLS trust, Bedrock and Vertex in the user's and the folder's settings, turn by turn, and
  checks that only the relay's placeholder key reaches the fake API and nothing reaches the wrong
  listeners, with a control turn that signs in with a stored subscription login. It prints the
  init's `apiKeySource` and when the live pins land against the first request. `--pins=endpoint`
  sends only the endpoint, the key and the two blanks, without the routing and trust pins, and is
  expected to fail;
- `nice -n 19 node scripts/claude-cli-hooks-proof.mjs` puts hooks and a status line command in the
  user's, the folder's and a plugin's settings, with `disableAllHooks: false`, and checks that a
  subscription chat runs them and a DeepSeek and a Claude API chat do not.

On every SDK or CLI bump, run both again, with `scripts/deepseek-cli-proof.mjs`, and check
`CLAUDE_CLI_PINNED_ENV` against the CLI's variable names.

**Checking a running relay.** `scripts/claude-api-live-check.mjs --relay <url> --cwd <scratch folder>`
(token in `OAR_RELAY_TOKEN`) runs short turns on `claude-sonnet-5-5` (`--model` for another), on the
key saved in the relay:
- a tool turn that writes and reads a file;
- a follow-up that must name the file (the CLI resumed on the key);
- the context panel of the chat;
- the settings route refusing a Claude OAuth token without storing it or quoting it;
- with `--cap`, a send refused at a lowered monthly cap, and the cap put back;
- with `--bad-key`, a turn on a key Anthropic refuses, which must end with the Claude API key note.
  The saved key is not put back: enter it again afterwards, and run this last, on a test relay.

It then deletes the chat. It costs real money on the API key: run it only with the account owner's
go-ahead.

### Claude Cloud workers

Claude Cloud conversations run `server/claude-cloud-worker/claude-cloud-session-worker.mjs`, a
plain Node process like the Claude worker, with `[claude-cloud-worker <time>]` log lines under
`tmux attach` and in `worker-<sdk-session-id>.log`. It runs no agent and no CLI. The agent lives in
a session at Anthropic; the worker posts the user's messages there and follows the session's event
stream (`claude-cloud-session-process.mjs`). So the log is where to look for what the worker did,
and the session's page on claude.ai (the link in the conversation's cloud line) for what the agent
did.

The provider adds `COPILOT_WEB_RELAY_WORKER_KIND=claude-cloud` and `CLAUDE_CLOUD_RELAY_MODEL` to
the launch environment, and no credential. The worker reads the Claude CLI's login itself
(`shared/claude-cloud/credentials.mjs`; `CLAUDE_CONFIG_DIR` says where), and the token is in no log
line and no error text. Only a relay that runs on `CLAUDE_CODE_OAUTH_TOKEN` passes that variable
on, to cloud and Claude workers only and, under tmux, through the secret env file (`workerSecretEnvVarsFor`);
every other kind has it taken out of its launch environment on every path (`withoutForeignWorkerSecrets`).
Overrides: `COPILOT_WEB_RELAY_CLAUDE_CLOUD_WORKER_PATH` (worker script location),
`COPILOT_WEB_RELAY_CONFIG`, and for tests `OAR_CLAUDE_CLOUD_API_BASE_URL`, which points the relay's
and the worker's cloud client at a fake API on the same machine; a value that is not a loopback
`http(s)` URL is ignored (`shared/claude-cloud/base-url.mjs`).

**The event stream.** `GET /v1/code/sessions/<id>/events/stream` is server-sent events. The worker
only reads `client_event` frames: the frame's `id:` is the event's sequence number, its data is
`{ event_type, source, sequence_num, payload }`, and `payload` is a plain Claude Code SDK message
(`assistant`, `user`, `system`, `result`, `control_request`, `control_response`,
`rate_limit_event`, `env_manager_log`, …). `session_update`, `delivery_update` and `ephemeral_event`
frames and the keepalive comments carry nothing a turn needs.
`claude-cloud-event-normalizer.mjs` maps events to relay actions; its header lists the channels.
The same events can be read as a paged log (`GET …/events?sort_order=asc&cursor=<sequence>`),
which is what a restarted worker does. Every expectation about these shapes lives in
`shared/claude-cloud/api-client.mjs`, because the API is measured, not documented.

A turn is everything after its user event up to the first `result`. In the log, look for:

- `queue.deliver received … msgId=…`: a delivery arrived;
- `cloud event stream dropped mid-turn; reconnecting reason=… after=<sequence> in=<ms>`: the
  stream ended or could not be opened, and is reopened after the last event handled, with a pause
  growing from 1 s to 15 s. No byte for 120 s, keepalives included, counts as a drop. After five
  minutes without a stream the row is requeued;
- `closing the idle cloud event stream`: only with `idleCloseMs` set. By default the stream stays
  open between turns, because the session may take a turn of its own (see below); between turns a
  dropped stream is reopened with the same pauses for five minutes, then left to the next delivery;
- `login nudge ran|skipped …`: the login in the file had run out, and the worker asked the relay to
  let the CLI refresh it (`POST /api/claude-cloud/login-nudge`, which runs `claude auth status`
  and answers what the file holds now, never the token);
- `cloud set_model refused …` / `cloud attribution request refused …`: a control request the API
  answered with 400. The turn goes on without the switch or the setting, with one activity line;
- `stray turn registration failed` / `stray cloud turn not registered; skipping it until its
  result`: a turn the session started by itself could not get its continuation row;
- `cloud turn failed <code> …`: the code is one of the client's (`login_expired`,
  `github_not_connected`, `repo_access_denied`, `environment_missing`, `rate_limited`, `not_found`,
  `transient`, …). `transient` requeues the row; the others answer it with what to do.

**What the worker sends besides messages.** Three control requests go over the same event API
(`POST …/events` with `event_type: "control_request"`), each answered by a `control_response` on
the stream: `interrupt` (Stop), `apply_flag_settings` (the commit attribution; inside the create
call in front of the first message, and before a later message when it changed; `null` takes a
key out again) and `set_model` (before a message whose model is not the one the worker last gave
the sandbox; the sandbox answers with a fresh `system/init`). After a worker restart the worker
does not know what the sandbox holds and sends both once.

**Turns the session starts by itself.** An event that opens a turn while no turn of ours runs (a
text `user` message from another client such as claude.ai, an `assistant` message, `system/init`
or `background_tasks_changed`) makes the worker register a continuation row
(`POST /api/continuation-turn`, trigger `cloud_client_message` or `cloud_turn`) and publish the
turn under it, like the local workers' background continuations. Turns that happened while no
worker ran are not recovered: the catch-up reads only the delivered turn.

**The usage limit.** The worker feeds the turn's events to the Claude worker's tracker
(`shared/claude-usage-limit.mjs`): reports go to `POST /api/claude-usage-limit`, and a failed
`result` with a rejected report is published as the usage-limit terminal error, which the relay
turns into a pause (`usage-limit-pause-service.mjs`, for `claude` and `claude-cloud`).

**Why a redelivery is safe.** Two things keep a queue row that is delivered a second time from
becoming a second prompt in the cloud:

- *The resume cursor.* `runtime_sessions.claude_cloud_last_sequence` is the sequence number of the
  last finished turn's `result`. The worker reports it through `POST /api/claude-cloud-session`
  after every `result`; it is never a point inside a turn, and the relay never moves it back. It
  rides on every delivery as `claudeCloud.lastSequence`, next to the session id, so a worker that
  starts cold needs nothing but the delivery: it reads the session's event log on from the cursor
  (`catchUp`) before it sends anything.
- *The deterministic message uuid.* The user event's `uuid` is derived from the queue row id
  (`claudeCloudMessageUuid`), not random. A row that is delivered again names the same message, so
  the worker finds it in the log (or, in the same process, in `session.sent`), takes the turn that
  message already started as its own, and publishes that turn's events again under the new
  attempt. A turn that finished while no worker ran is answered from the log alone. The first
  message works the same way: the create call carries the uuid, and a repeated create is answered
  with the session that already exists.

**Re-running a turn.** To watch a turn being published again without spending a new cloud turn,
end the worker *process* while the turn runs (`tmux kill-session -t <sdk-session-id>`, or kill the
pid). The relay's dead-worker recovery returns the row to the queue (it counts as a retry), and
the worker that gets it next follows the turn from the log as described above. **☠️ Kill session**
(`POST /api/session-worker/<sdkSessionId>/kill`) is not that: it fails the rows the worker owned,
and whatever is sent afterwards is a new queue row, so a new user event and a new, billed turn at
Anthropic. The unit suites replay scripted event sequences against the runner
(`claude-cloud-session-process.test.mjs`, harness `claude-cloud-test-harness.mjs`), and
`tests/claude-cloud.spec.mjs` runs whole turns through a relay and a worker of its own against a
fake API on a loopback port (`tests/fake-claude-cloud-api.mjs`). Both cost nothing; prefer them.

**Never run the worker entry bare from an agent's shell.** The entry starts at import, takes its
session id from `--session-id` *or from `SESSION_ID` in the environment*, and its relay from
`COPILOT_WEB_RELAY_CONFIG`. A shell inside a relay session inherits both from the live relay, so
`node server/claude-cloud-worker/claude-cloud-session-worker.mjs` there registers a second worker
for the very session the agent is running in, against the live relay. To check that the file
parses, use `node --check server/claude-cloud-worker/claude-cloud-session-worker.mjs`; to exercise
the logic, run the tests. The Claude, Cursor and Grok worker entries read `SESSION_ID` the same
way.

A live cloud turn costs real money on the relay host's Claude account. Run one only with the
user's explicit go-ahead.

**Checking a running relay.** `scripts/claude-cloud-live-check.mjs --relay <url> --repo
<owner/repo>` (token in `OAR_RELAY_TOKEN`) runs one short cloud turn on a scratch repository and
checks the provider switch, the login, the repository list, create, the commit trailer against the
attribution mode, the session binding and the archive on delete. Exit code 0 means every check
passed. Use it after a restart or a deploy, on each relay.

**After the Claude account of the host changes.** The cloud environment id stored in the settings
belongs to the account that was logged in when it was chosen, and so do the cloud sessions of the
existing chats. Open Settings → Providers → Claude Cloud, switch the provider on again if it is
off and pick an environment of the new account; chats bound to a session of the old account
answer `not_found` and need a new chat.

### Copilot SDK workers

Copilot, OpenAI BYOK and OpenAI image conversations run
`server/copilot-worker/copilot-sdk-session-worker.mjs` (worker kind `copilot-sdk`) as a plain Node
process — same shape as the Claude worker, and with the same `[copilot-sdk-worker …]` log lines
under `tmux attach`. There is no engine to choose and **no TUI to inspect**: the worker drives the
Copilot CLI's bundled SDK runtime headlessly. A stored `copilot_engine=extension` from an earlier
version is ignored, with one log line at relay start.

Prerequisite: an installed GitHub Copilot CLI (`npm i -g @github/copilot` or the vendor's
installer) that has run once. The SDK is the `copilot-sdk` folder inside the CLI's version folder.
The relay looks it up for every launch (`resolveCopilotSdkLaunchPath` in
`server/copilot-sdk-runtime.mjs`) and hands it to the worker as `COPILOT_SDK_PATH`, so installing
or updating the CLI needs no relay restart:

- `COPILOT_SDK_PATH` in the relay's environment wins, as given. Then `sdkPath` in the config (with
  or without `cliPath`); `sdkVersion` asks for one version.
- Otherwise it scans the CLI's version folders (`<base>/<platform>-<arch>/<version>/` and
  `<base>/universal/<version>/`) under these bases, in this order (`getCopilotBaseDirs`):
  `$COPILOT_PKG_DIR`, `$COPILOT_PKG_CACHE_HOME/pkg`, `$COPILOT_CACHE_HOME/pkg`, the platform cache
  (`%LOCALAPPDATA%\copilot\pkg` on Windows, `~/Library/Caches/copilot/pkg` on macOS,
  `${XDG_CACHE_HOME:-~/.cache}/copilot/pkg` on Linux), `~/.copilot/pkg`, then the older places
  (`~/Library/Application Support/copilot/pkg` on macOS,
  `${XDG_DATA_HOME:-~/.local/share}/copilot/pkg` on Linux). A version folder counts only with
  `copilot-sdk/index.js` and `app.js`; the newest version across all bases wins (a tie goes to the
  earlier base).

Without the SDK the relay has no Copilot: starting a Copilot, OpenAI BYOK or OpenAI image session
fails with *Copilot SDK not found. Install the GitHub Copilot CLI and run it once (copilot
--version); no relay restart is needed. Looked in: …*

Run the worker manually against a live relay:

```bash
COPILOT_WEB_RELAY_WORKER_KIND=copilot-sdk \
COPILOT_SDK_PATH=~/.cache/copilot/pkg/linux-x64/<version>/copilot-sdk \
COPILOT_WORKSPACE_ROOT=/path/to/workspace \
COPILOT_RELAY_MODEL=gpt-5.4-mini \
node server/copilot-worker/copilot-sdk-session-worker.mjs --session-id <sdk-session-id>
```

Useful overrides: `COPILOT_WEB_RELAY_COPILOT_SDK_WORKER_PATH` (worker script location),
`COPILOT_SDK_RELAY_IDLE_SHUTDOWN_MS` (runtime idle close, default 10 min),
`COPILOT_SDK_RELAY_TURN_STALL_TIMEOUT_MS` (stall watchdog with nothing in flight, default 120 s,
`0` disables; see [The stall watchdog](#the-stall-watchdog)),
`COPILOT_SDK_RELAY_BACKGROUND_TASK_TIMEOUT_MS` (an emergency override for how long live background
agents and shells alone may hold the runtime open; `0` = no limit).

Without the override the worker follows the relay's *Background task timeout* slider, which rides
every delivery payload exactly as for the Claude worker (default 4 h; `0` = unlimited). Since 2026-09-25
Copilot background agents and detached shells are read from the runtime's task registry
(`rpc.tasks.list`), listed in the composer's task panel with a working **Stop** (`rpc.tasks.cancel`),
and on cap expiry they are **cancelled** rather than forgotten — so the slider is a choice the user
can see and undo, and the old separate 30-minute default is gone. Runtimes without `rpc.tasks` (older
bundles) fall back to the event-scraped detached-shell tracking: non-stoppable shell cards, and a cap
expiry that forgets the shell (the runner's `DEFAULT_BACKGROUND_TASK_TIMEOUT_MS`, 30 min, applies only
when no getter is supplied, i.e. in tests). Stopping the runtime still kills its detached children.

Live testing spends real Copilot quota: **the cheapest Copilot model the runtime lists
(`gpt-5.4-mini` as of 12/2026) is the only sanctioned model for live relay tests**, per the standing
live-testing policy, and only with the user's explicit go-ahead.
Everything else belongs in the unit suites, which drive the worker against a fake SDK client.

## The stall watchdog

The Copilot, Cursor, Grok and Claude workers fail a turn whose runtime has sent nothing for too
long. How long depends on what the runtime is doing, which the worker reads off the events it
already gets (`shared/worker-runtime/turn-liveness.mjs`):

| Phase | Default | Meaning |
| ----- | ------- | ------- |
| idle | 120 s | nothing is in flight: the session is opening, or the runtime is between steps |
| model | 300 s | a model request has started and not finished |
| tool | 30 min | a tool call has started and not finished |

The windows differ because silence does. A command that prints nothing produces no event until it
exits; a model request produces a delta every few seconds for as long as the provider streams, and
none while it does not. The numbers behind this are in the module's header. Cursor and Grok have
no idle phase inside a run: once the run has started it is a model request unless a tool call is
open.

The Cursor SDK reports only the tool calls it has a type for. Others, among them the wait on a
background shell (`awaitToolCall`, SDK 1.0.36), web fetches and input to a running shell, send no
event at all, on either surface; the only trace is the step's `tool-requests-listed` count. The
worker counts the calls listed beyond those reported as one open tool until the model writes
again. The cost: the model request that follows such a call has the tool window until its first
output, because nothing tells the worker when the call ended.

Overrides, for every worker: `OAR_TURN_STALL_IDLE_MS`, `OAR_TURN_STALL_MODEL_MS`,
`OAR_TURN_STALL_TOOL_MS` (`0` = no limit for that phase). When only the idle window is set, by
this variable or by `COPILOT_SDK_RELAY_TURN_STALL_TIMEOUT_MS`, the other two keep their proportion
to it. These variables, like the `COPILOT_SDK_RELAY_*` overrides above, are not on the tmux
launch's export list (`buildTmuxWorkerShellCommand`), so a worker started under tmux sees them
only when the tmux server or the login profile has them (see
[Session workers under tmux](docs/configuration.md#environment-variables)).

While a turn is kept past the idle window, the Copilot worker asks its runtime once per idle window
whether it is still there (`ping`, 5 s to answer). A runtime that does not answer fails the turn at
once. The other two runtimes have no such request; a dead Grok agent is noticed by its process
exiting.

The Claude worker (and the Claude API and DeepSeek workers, which run the same CLI) has its own
numbers and its own way to end the turn. Its CLI sends a heartbeat every 30 s while a tool runs in
silence, a frame about every second while the model works and an `api_retry` before each backoff
(SDK 0.3.283, measured), so the model window is 10 minutes (`OAR_TURN_STALL_MODEL_MS`), the tool
window 30, and there is no idle phase: inside a turn the CLI waits for the model unless a tool is
open. From 2026-09-29 to 0.9.31 the worker only logged such a turn, to measure the silences first:
on two relays in seven weeks, every turn that went on after a silence past the window had been
open while the host slept, and the two that were silent while the host was awake never spoke
again (one held its session and three queued messages until Stop was pressed 48 minutes later;
the section *A running turn that went quiet* in `claude-session-process.mjs` has the account).

A turn past its window is written to the worker's log (`running turn quiet for …; ending it`,
with what was in flight) and ended in two steps, because ending it means more here than for the
other workers: the CLI process also carries the session's background tasks.

1. The worker asks the CLI to interrupt the turn. A CLI that still works ends it, and the turn
   fails with `claude.turn-stalled` above what it had written. The process and its background
   tasks stay; with nothing left in it, the process is released, so the next message starts a new
   CLI on the same session.
2. A CLI that has not ended the turn 60 s after the interrupt (`interruptGraceMs`) is stopped,
   with its background tasks. The turn fails with the same code and a note that says so.

Messages steered into the turn were not answered by it. The CLI normally opens a turn of their own
for them after the interrupt; when it was stopped, or opens none, they go back to the queue
without a retry penalty and run on the new CLI.

Between turns there is no turn to watch, but the same thing can happen: a message is pushed to an
idle CLI that never speaks again. The pending-delivered watchdog (5 minutes) used to fail that row
and keep the CLI, so every later message failed the same way. Now a CLI that has sent nothing at
all since the push is stopped and the row goes back to the queue, once per row; a CLI that did
speak and then dropped the message is kept and the row fails as before.

Stopping the CLI is the SDK's abort. On Windows that ends `claude.exe` alone, so the worker ends
the CLI's process tree first (`taskkill /PID <pid> /T /F`, `claude-cli-process.mjs`); it knows the
pid from Node's `child_process` diagnostics channel, since the SDK does not say which process it
started. The watchdog itself lives in `claude-quiet-turn.mjs`.

The same 60 s bound a Stop: the CLI acknowledges an interrupt at once, but only the turn's result
closes it, and a CLI whose turn is stuck sends none. Before, such a turn was shown as stopped
while the worker went on holding it, with every message behind it. Now the CLI is stopped after
the grace, the steered messages settle as stopped with the turn (as after any Stop), and the next
message starts a new CLI.

Not counted as silence: an open question or permission card, a compaction, a relay tool call the
worker itself is waiting on (`relay_tool` with a long `wait_seconds`, an approval card), a
publish the relay is slow to take, and the wait an `api_retry` announces (`retry_delay_ms`). Nor
the time the host slept: when two ticks of the worker's lifecycle timer are more than 30 s apart
(a suspend, a blocked process), the clocks start over, and the turn has the whole window after
the wake. Two contexts are left alone altogether: a provisional adoption after a compaction, which
has its own way out of silence, and a row opened for a background agent's question between turns,
which has no turn of the CLI behind it until the main agent works again.

The Claude Cloud worker has no stall watchdog either, and does not use `turn-liveness.mjs`. What
it watches is its connection, not the agent: an event stream that delivers no byte for 120 s,
keepalives included, is reopened after the last event handled, and a stream that stays away for
five minutes hands the row back to the queue, where the next delivery follows the same turn
instead of sending it again (see [Claude Cloud workers](#claude-cloud-workers)). A cloud turn that
is quiet while its stream is alive is left running; the worker cannot stop the sandbox, only ask
it to (`interrupt`).

A question card, a `relay_tool` call and a compaction hold the watchdog whatever the phase. What
bounds a turn that stays quiet and alive under such a hold is the relay's turn ceiling.

A `relay_tool` call can be quiet for long: `wait_seconds` goes up to the relay's **Longest wait
per tool call** (`remote_relay_max_wait_seconds`, 600 s by default, 120 to 3600 s), and an
approval card adds the time the user takes. Nothing on the way cuts that short. The worker's
request to `/api/remote-relays/tool` is a long call without a client-side timeout
(`executeRemoteRelayTool`), the MCP adapters allow a tool call 8 hours
(`REMOTE_RELAY_TOOL_CALL_TIMEOUT_MS`), and the relay does the waiting itself by reading the
target's transcript every 2 s with short requests (`pollForReply`), so no single request to a
paired relay or to the loopback stays open for the wait. The turn ceiling does not know about
the call: with a wait near the maximum and the default ceiling of 60 minutes, the ceiling's
recovery reaches the calling turn before the wait is over.

## Branches and landing

`main` is the only permanent branch, and the only one the public repository receives. Everything
else is a short-lived topic branch that lives on a **private** remote and is deleted once it has
landed. There is no long-lived `dev` branch.

Why it is set up this way: on a public host, deleting a branch does not delete its commits. They
stay fetchable by hash until the host's support purges them, so anything pushed there, including
a leak and the commit that cleans it up, is effectively permanent. On the private remote nobody
else can read them, and once the branch has landed squashed, its intermediate commits are not part
of any public history.

| Remote | What it is | What goes there |
| ------ | ---------- | --------------- |
| `origin` | the public repository | `main` and release tags, nothing else |
| `work` | your private working repository | topic branches, and a mirror of `main` |

Agents and scripts address the remotes **by name**; the URL behind `work` differs per
maintainer and is not recorded in the repository.

### One-time setup per checkout

```bash
pnpm run setup:git --work-url <url of your PRIVATE repository>
```

It sets `core.hooksPath` to `scripts/git-hooks` (shared by every worktree of the checkout), adds
the `work` remote, makes a bare `git push` go to `work`, and creates an empty hygiene denylist if
there is none. It is idempotent; run it again whenever in doubt. Then add your private names to
the denylist (see [Test authoring rules](#test-authoring-rules)).

**Your git identity is published too.** Every commit carries the author's and the committer's
name and e-mail address, and no later change takes them out of a published commit. If your usual
address is on a personal domain, give this repository its own neutral one. The setting is local to
the checkout; your global identity stays as it is:

```bash
node scripts/setup-git.mjs --email "<id>+<login>@users.noreply.github.com"
```

The setup warns when the identity in effect matches the denylist, `land` refuses to build a
commit with it, and the hook refuses to publish one.

### Day to day

```bash
git switch -c dev/<topic> origin/main   # start from the current public main
# ...commit as often as you like; these commits are never published...
git push                                # goes to the private remote
git fetch origin && git rebase origin/main   # when main moved meanwhile
pnpm run land -m "Subject line" --body-file notes.txt
```

`pnpm run land` refuses unless the branch is clean and sits on top of `origin/main`, then runs the
hygiene guard, the unit suite and the end-to-end suite on exactly the tree that is about to be
published. Only if all three pass does it build **one** squashed commit, push it to `origin/main`,
mirror `main` to `work`, switch the checkout to `main` and delete the topic branch locally and on
`work`. The squashed commit is built with `git commit-tree`, so the files on disk are never
touched; the relay usually runs from this checkout. `--dry-run` does everything except publish.
`--skip-e2e` exists for changes that cannot affect the app, and only when the user agreed.

One topic per branch: what lands is one commit, so its message has to describe one change.

**Working in a separate worktree.** Landing ends by switching the checkout to `main`, so it has to
run where `main` is not held by another worktree; it checks that first and says where to go.
Commit and push in the worktree, remove it, then `git switch dev/<topic>` in the main checkout and
land there.

pnpm passes everything after the script name to the script, so no `--` goes before the options
(pnpm would hand the `--` on as an argument). Without pnpm, call the script directly:
`node scripts/land.mjs -m "…" --body-file notes.txt`, `node scripts/setup-git.mjs --work-url <url>`.

### The pre-push hook

`scripts/git-hooks/pre-push` (logic in `scripts/pre-push.mjs`) runs on every push:

- To `origin` it accepts only `main` and tags, refuses a non-fast-forward of `main`, and scans
  the commits being pushed (messages and added lines) for machine fingerprints, the `gh`
  account, denylist names and secrets. It also checks the **author and committer headers** of
  those commits against the denylist. Deleting a branch is always allowed.
- To any remote it first runs the hygiene guard over the working tree.

The two overrides are environment variables, deliberately not flags:
`OAR_ALLOW_PUBLIC_BRANCH=1` and `OAR_ALLOW_PUBLIC_REWRITE=1`. They are for a maintainer repairing
the public repository by hand. What counts as a leak is defined once, in
`scripts/hygiene-patterns.mjs`, and shared with `server/test-hygiene.test.mjs`.

The hygiene files themselves (`server/test-hygiene.test.mjs`, `scripts/pre-push.test.mjs`) have
to spell out example secrets and fingerprints, so they are exempt from those patterns. They are
**not** exempt from private names: both the suite and the hook check them against the denylist
and the `gh` account. Every example in them is invented.

### If something private was published anyway

Rewriting and force-pushing removes it from the branch, not from the host: the old commits remain
fetchable by hash. Rewrite first, then ask the host's support to purge the unreachable commits and
cached views, and treat any secret among them as compromised.

Every clone that had the old commits keeps them too, held by its reflogs. Clean each one with:

```bash
node scripts/prune-local.mjs                  # lists what would be deleted, changes nothing
node scripts/prune-local.mjs --list gone.txt  # the same, written to a file for review
node scripts/prune-local.mjs --apply          # deletes; cannot be undone
```

Do **not** use `git reflog expire --expire=now --all` for this. It also empties the stash reflog,
and every stash except the newest exists only there: they disappear from `git stash list` and the
following `git gc` deletes them. The script expires every reflog except the stash's, in all
worktrees of the repository. Besides the rewritten commits, a prune removes whatever else nothing
refers to any more: commits of deleted branches, pre-rebase copies, and stashes dropped earlier.
Read the list first.

## Tests

### Node version

**The unit suite requires Node.js 24+.** This is not a style preference — Node 20 and 22
both fail `createWorkerSecretEnvFile uses owner-only permissions and cleans up` with
`failureType: 'cancelledByParent'`, because their test runner cancels subtests that outlive
the parent. Node 24 awaits them. Measured on the same tree:

| Node | Result |
| ---- | ------ |
| 20.19.2 | 26/28 in `session-worker-launch-service.test.mjs` — 1 failure |
| 22.23.2 | 26/28 — same failure |
| 24.19.0 | 28/28 |

If you hit exactly that one failure, check `node -v` before assuming a regression. Debian's
apt `nodejs` is still on 20, so use nvm:

```bash
nvm install 24 && nvm alias default 24
```

On Debian, add nvm's init to `~/.profile` as well as `~/.bashrc` — `~/.bashrc` returns early
for non-interactive shells, so `bash -lc 'node …'` (CI, scripts, `wsl -e`) would silently keep
using `/usr/bin/node`.

### Unit tests

Unit tests are colocated as `*.test.mjs` and run with the Node test runner. They load the agent
SDKs from the machine-wide test SDK folder, which you fill once per machine (and again after a
pin changes; `pnpm test` says when):

```bash
pnpm run test:sdks  # once per machine and pins: the pinned agent SDKs into the shared test SDK folder (or OAR_TEST_SDK_DIR)
pnpm test           # quiet: prints only failing tests (with their file's stderr) and a summary line
pnpm run test:verbose   # the same run with Node's spec reporter: every test, passing or not
```

`pnpm test` uses `scripts/node-test-failures-reporter.mjs`, so a green run is a single line. That
keeps the output short where a tool or an agent reads it; use `test:verbose` to watch a run. While it
runs, a progress line (`… N tests done, F failed (Ts)`) shows that it moves: rewritten in place on a
terminal, a new line every 30 seconds in a log or a pipe. `OAR_TEST_PROGRESS=0` turns it off.

Expected: **0 fail** everywhere; **9724 pass / 11 skip on Linux (0.9.27, 2026-11-12)** — the count
grows with every change, so treat it as a floor. The Linux skips are Windows-only checks (drives, the generated
cmd launchers and their waits, schtasks and Windows PowerShell). Windows runs the same suite with **33 skips** that
are host-gated (0600 file modes, symlinks, `ps`, tmux, a real `sh`, POSIX checkout paths for the systemd unit) and run on Linux (0.9.28, 2026-11-15: **9893 pass / 0 fail** of 9926).

Unit tests are **safe to run while a live relay is running**: they use in-memory SQLite,
temp directories, and injected `spawnImpl`/`execImpl` fakes — nothing binds a port, spawns
a real process, or touches `server/data`.

The suite is expected to be green on every platform. A failure after your change is a
regression — fix it before moving on.

In CI the unit workflow (`.github/workflows/unit.yml`) runs only when started by hand (**Run
workflow**), not on pushes or at night: run the suite yourself before you push.

The hygiene guard's test-file rules walk the working tree on disk (not `git ls-files`), so
leftover agent worktrees under `.claude/worktrees/` get scanned too and can fail `pnpm test` in
the main checkout. Remove them (`git worktree remove …`) before running the suite there.

To run a subset, use `pnpm run test:files <files>`: the same preloads and reporter as `pnpm test`,
with the files you name instead of the globs. A bare `node --test <files>` skips the preloads, and
on Node 22 it cancels tests that await an unref'd timer ("Promise resolution is still pending but
the event loop has already resolved"). Match `*.test.mjs` explicitly — pointing the runner at a
directory makes it try to execute the implementation modules alongside the tests, which fails:

```bash
pnpm run test:files server/claude-worker/*.test.mjs
pnpm run test:files shared/*.test.mjs
pnpm run test:files server/services/context-usage-view.test.mjs
```

### End-to-end tests

```bash
pnpm run test:e2e
```

Expected: **295 passed / 0 failed / 6 skipped on Linux (0.9.10, 2026-10-12)**, and on Windows (0.9.9) 201
passed / 29 skipped (the skipped ones are host-gated; 24 of them are the Claude Cloud specs, which run only on Linux). Two question-card
tests in `relay-question-ui.spec.mjs` (`:82` and `:386`) are **known flaky** and usually pass on
Playwright's single retry; across five full runs they failed 0–2 times each with no relation to what
else was in the suite. Treat a failure there as flake only after re-running — anything else failing
is a regression.

The e2e runner spawns its own `server.js` on a free port with an isolated state directory
(`COPILOT_WEB_RELAY_DATA_DIR` + `COPILOT_WEB_RELAY_CONFIG` pointed at a temp dir), so it can
run alongside a live relay without touching its database, singleton lock, or config. `HOME`,
`USERPROFILE`, `COPILOT_SESSION_STATE_DIR` and `CLAUDE_CONFIG_DIR` are redirected into the
same temp root, so no host provider state (Copilot sessions, Claude credentials) is visible
to it. The test server also runs with `COPILOT_WEB_RELAY_DISABLE_CLI_SPAWN=1`, so it never
launches real Copilot CLI clients, Claude workers, or `claude auth login/logout/status` —
every one of those spawn paths refuses outright. With session worker routing on (the default,
and what the shared test server runs with) and this switch set, a worker launch is deferred
rather than failed: a new chat still opens, its turn stays queued and nothing is primed again, and a worker that
reports with the session's id (a test's fake worker) takes it. Set `RELAY_E2E_ALLOW_CLI=1` explicitly (with
user permission) if a run genuinely needs live turns (even then the auth subcommands are
pointed at `server/services/fixtures/claude-auth-stub.sh`, never the real CLI).

Three provider-CLI surfaces are stubbed the same way, each behind a **pair** of variables so the
kill switch can never be bypassed into running a real binary: `claude auth *`
(`COPILOT_WEB_RELAY_CLAUDE_AUTH_BIN` + `…_CLAUDE_AUTH_ALLOW_STUB_SPAWN`), the CLI installers
(`COPILOT_WEB_RELAY_CLI_INSTALL_COMMAND` + `…_CLI_INSTALL_ALLOW_STUB_SPAWN`, pointed at
`cli-install-stub.sh`), and `grok login/logout` (`GROK_CLI_COMMAND` +
`…_GROK_AUTH_ALLOW_STUB_SPAWN`, pointed at `grok-stub.sh`).

**`COPILOT_WEB_RELAY_CLI_BIN_DIR` is the one that matters most.** Provider-CLI *detection* walks
`PATH`, and an isolated relay still inherits the host's `PATH` — it has to, it runs `node` — so
without this pin `/api/cli/status` reports the developer's own `grok`/`claude`/`copilot`, and with
the install stub enabled it would run them. The variable **replaces** `PATH` and the descriptors'
own bin directories rather than being preferred over them, and every test relay gets it pointed at
an empty directory inside its temp state root. Specs seed a fake binary there to mean "already
installed"; a spec must never see, run, or modify a host install.

Extra arguments are forwarded to Playwright, so a single spec can be run in isolation:

```bash
node tests/run-e2e.mjs cache-rebuild.spec.mjs
```

Specs must resolve the relay URL, auth token, and database exclusively through
`tests/e2e-env.mjs` (fed by `run-e2e.mjs` via `PLAYWRIGHT_BASE_URL`, `RELAY_TEST_TOKEN`,
`RELAY_TEST_DATA_DIR`). Never read `server/config.json`, open `server/data/oar.db` (or
`copilot.db`), or target `http://127.0.0.1:3333` from a spec — those belong to the live relay.
`relayDbPath()` resolves the test relay's file. `pnpm test` and `run-e2e.mjs` fail a run that
leaves a new database file in `server/data` or anything in `server/backups` of the checkout
(`scripts/worktree-data-guard.mjs`).

**The backup specs need room in the temp folder.** `tests/db-backup.spec.mjs` starts relays in
`os.tmpdir()`, and a relay skips its backup when the disk would keep less than max(1 GiB, 5 %) free.
On a small temp disk (a tmpfs `/tmp`) the spec skips itself and says so. Run it with `TMPDIR` on a
disk with more than 1 GiB free (and 5 % of the disk to spare): `TMPDIR=$HOME/tmp pnpm run test:e2e`.
For a release gate a skip there counts as a failure.

That isolation env lives in `tests/relay-server-harness.mjs` (`startRelayServer`), which
`run-e2e.mjs` calls for the server every spec shares. It also pins `COPILOT_SDK_PATH` at a stub
directory, so a relay's answer never depends on what the host has installed. Session worker routing
is always on and the server launches no worker: a spec that needs a turn to run plays
the session's worker through `tests/helpers/fake-worker.mjs` (it takes the queued message, keeps
the worker's heartbeat while it holds the turn, and answers). A spec that needs a *differently
configured* relay boots its own throwaway one from the same helper rather than copying the env
block — `tests/cli-install.spec.mjs` does this because a successful install rewrites that relay's
`config.json`, binds `GROK_CLI_COMMAND` into its process env and hoists its `PATH` — none of which
the shared server's other specs should inherit. `tests/claude-cloud.spec.mjs` does it because it needs what the shared
server forbids: worker launches, for a real Claude Cloud worker (in a tmux server of its own, so
the spec is skipped on Windows). `tests/agent-sessions.spec.mjs` boots
two: a plain one, because it switches the agent-sessions setting, and one set up like the cloud
spec's for a `claude-cloud` session created through the tool (that half is skipped on Windows
too). It runs no model: it posts to `/api/remote-relays/tool` as a worker's tool adapter would
and answers the approval card itself.
Keep that rare: it costs a server boot per relay.

**A test relay must never reach the Anthropic API.** The Claude Cloud client sends the Claude
login to its base URL, so the harness pins `OAR_CLAUDE_CLOUD_API_BASE_URL` to a loopback port
nothing listens on and clears `CLAUDE_CODE_OAUTH_TOKEN` for every test relay (the credentials file
is already out of reach through `CLAUDE_CONFIG_DIR`). The cloud spec overrides both for its own
relay: the URL of `tests/fake-claude-cloud-api.mjs`, and a token only that fake accepts. The
variable cannot name another host: `shared/claude-cloud/base-url.mjs` ignores everything but a
loopback `http(s)` URL.

### Live smoke tests

`tests/agents/` contains smoke tests that send real prompts through a **live** relay. They are
excluded from `pnpm test`, skip unless `RELAY_TEST_TOKEN` is set, and must never be run
implicitly:

```bash
pnpm run test:agents:smoke   # requires a live relay + RELAY_TEST_TOKEN; ask the user first
```

Do not run tests that spawn Copilot CLI clients unless explicitly permitted.

### Relay smoke test per provider

`scripts/relay-smoke.mjs` (`pnpm run smoke:relay [flags]`) boots relays built from this
checkout and drives them through their HTTP API, as the UI does. It catches wiring the unit
tests cannot see, because they import modules and inject services. Each relay is a throwaway:
its own state root (data folder, config, HOME, temp folder, port above 40000) inside `--scratch`
(default: the temp folder). The tool refuses to start (exit 2) when a pinned folder is unset,
outside that root, or a folder a live relay uses, and on an unknown flag. It stops only the
relay it started, and deletes the state roots at the end, also when it is stopped (Ctrl-C,
SIGTERM, SIGHUP). With `--keep` it keeps them but deletes their databases (`oar.db` with its
`-wal` and `-shm`), the only place a key was written; a database it cannot delete fails the run.

- **Static (relay A, no model, no key):** the runtime under `tests/helpers/runtime-probe.mjs`.
  It calls every parameterless GET under `/api` and every `/api/settings/*` POST except a few
  that reach past the machine; no answer may be 501 or "service missing". It also starts every
  worker entry file by its path, and again through a link whose path holds a space; each must
  reach its main (exit non-zero without a session id, not exit 0 with no output).
- **Bindings (relay B, `node server/server.js` with workers):** per provider kind, bootstrap,
  then `runtime_sessions.provider_type` and the launched worker's kind must both equal the kind.
  A kind without a credential runs this check on a placeholder key whose base URL is a closed
  local port, so nothing reaches a provider.
- **Live (relay B, with a credential):** a turn, a steer into a running turn, a background task
  whose result starts a continuation turn, and a `relay_tool list_sessions` call, on the kind's
  cheapest model. It prints each kind's cost from `turn_token_usage`, a few cents per run.

The provider kinds come from the relay's registries (the worker kinds on the Claude SDK; a
model-bridge kind once it has a catalog row), never from a list in the tool. The live part
needs the test SDK folder (`pnpm run test:sdks`; on Windows `%LOCALAPPDATA%\oar\test-sdks`
unless `OAR_TEST_SDK_DIR` names another folder). At the end the tool stops relay B's session
workers through their kill route before it stops the relay, since workers outlive a relay stop;
on Windows a worker still running is then ended with its tree (`taskkill /T`), and one that
outlives that is a FAIL row. A part of the run that throws is a FAIL row of its own, and the
summary is still written.

Credentials reach the scratch relay only through its own settings routes. There are three
ways to provide them:

- `--keys-from <data dir>`: opens that relay's database read-only and reads only the provider
  key rows.
- `--key-file <kind>=<path>`: a file holding one key.
- `--claude-config-dir <dir>`: a Claude login folder for the subscription kind. The account's
  own `~/.claude` (of its real home, of `$HOME`, and `$CLAUDE_CONFIG_DIR`) is refused, and so is
  any relay folder the tool knows of.

With `--static-only` none of them is read: the scratch relay gets placeholders only. Keys are
never printed or written to the summary.
**SKIP** means the check did not run, mostly for lack of a credential (or with
`--static-only`). It never counts as PASS. Exit 0 means no FAIL (SKIP alone is 0), 1 means a
check failed, 2 means the tool refused to run.

Other flags:

- `--only <kinds>`
- `--model <kind>=<id>`
- `--static-only`: no live turns and no key
- `--json <path>`: the summary, by default in the scratch folder
- `--live-dir <dir>`
- `--timeout <s>`

### Test authoring rules

**Every test runs as a live relay does.** Session worker routing, strict continuation answers and
generated-image continuity are always on, in the shared e2e relay and the unit suites as in a live
relay, and no test can turn them off.

- *e2e: play the worker through `tests/helpers/fake-worker.mjs`.* No spec talks to
  `/api/pending` or `/api/heartbeat` itself. A spec starts its conversation as the web client does:
  `startConversation({ text })` makes it through `POST /api/conversation/bootstrap`, bound to its
  session from the start, sends the first message and returns it with the session's fake worker
  (`bootstrapConversation()` alone, for a first message that is not a plain one).
  `worker.take(messageId)`, or `fakeWorkerFor(queued).take(messageId)`, takes a queued message as
  its session's worker (it names the session, the conversation and the test process's pid, and
  keeps the worker's heartbeat while it holds the turn); `worker.respond(...)` or `respondAsWorker(messageId, body)` answers it; `completeTurn(queued,
  body)` does both for a spec that only needs the reply to exist. The helper echoes the row's
  `attemptId` on the reply and on a requeue; a spec's own posts about a taken row (stream, thought,
  activity, sub-agent, question, board) spread `...attemptOf(messageId)` into their body, so the
  relay fences them as it fences a real worker's. Every spec that uses the helper ends with
  `test.afterAll(() => settleFakeWorkers())`: a turn still held at the end of the file is answered
  and named in the output, so it cannot stay running under the next spec. Settle the turns you
  take yourself; that line is the net, not the plan.
- *unit: build route deps from `server/feature-flags-test-harness.mjs`.* `featureFlagsOn()` is the
  flag object a live relay runs with (route code reads the raw object with `=== true`, so `{}`
  means "all off"), and `fakeSessionWorkerSupervisor()` stands in for the supervisor a bootstrap
  asks for its worker.
- *Tests of an "off" side carry a marker,* so they can be found and removed with the flag: an e2e
  spec that boots a relay with a flag pinned off says `// routing-off case: goes with the flag`
  next to the override, a unit test says `// off-path case: goes with the flag`. The markers in
  `server/features.test.mjs` cover the tests of the flag registry itself, which go away with the
  flags.

- **No personal data, machine fingerprints, or secrets in test files.** Use fictional values:
  `C:\Users\dev`, `/home/dev`, `user@example.com`, obviously fake tokens. Never embed real
  usernames, home paths, hostnames, e-mail addresses, or credentials — not even your own.
  `server/test-hygiene.test.mjs` enforces this and fails the suite on violations.
- **No real accounts or private project names either, anywhere git publishes.** The guard also
  reads the GitHub login your `gh` CLI is signed in to (its local `hosts.yml`, no network) and
  fails on any file naming it; fixtures use `example-org/demo`. Names no machine property
  reveals (your other projects, their ticket ids, personal domains) go into an untracked
  `.git/info/hygiene-denylist`: one entry per line, `#` for comments, matched case-insensitively
  as whole words, so the list itself is never published (`OAR_HYGIENE_DENYLIST` points at another
  file). Create it on every checkout you work in; without it that check is reported as skipped.
  Agents writing fixtures from what a live relay shows are the usual source of such leaks.
- **Platform behavior is injected, not detected.** Services take `platform`, `homedir`, `env`,
  `spawnImpl`/`execImpl` parameters; tests pass `'win32'`/`'linux'` explicitly so the whole
  suite runs identically on any OS. Do not write tests that branch on `process.platform` —
  if a test genuinely cannot run on the host OS, skip it explicitly:
  `test('…', { skip: process.platform !== 'win32' }, …)`.
- **The path module is injected too.** A service that joins onto a caller-supplied base dir
  takes `pathImpl` (or `path`), defaulting to the host's — see `normalizeCloudflaredTunnelConfig`,
  `prepareWorkerLogFile`, `normalizeSshTunnelConfig`, `resolveClaudeProjectsRoots`. Tests then
  pass `path.posix` **and** `path.win32`, so both halves run on both machines:

  ```js
  const cfg = normalizeCloudflaredTunnelConfig(raw, { configBaseDir: '/srv/relay', pathImpl: path.posix });
  ```

  Without this, `path.join('/var/log/relay', 'w.log')` yields `\var\log\relay\w.log` on Windows,
  and a hardcoded POSIX expectation passes on Linux while failing on Windows.
- Paths in fixtures should be built with `path.join()` or use both-separator expectations
  where the code under test normalizes separators.

`server/test-hygiene.test.mjs` enforces the three rules above mechanically:

1. bare `process.platform` in a test,
2. an undeclared win32 path shape (`"C:\…"`, `/^[A-Za-z]:$/`),
3. an undeclared **POSIX join** — an assertion expecting a literal that strictly extends a POSIX
   literal the same test block passed in, which is the exact signature of "the implementation
   joined onto my base dir with the host's separator".

Each is escaped file-wide by naming `path.posix` / `path.win32` / `win32`, gating with `skip`, or
annotating a line `host-platform:` (real host behavior is under test) or `platform-agnostic:` (the
value never reaches path semantics — e.g. an HTTP route path, which is `/`-separated everywhere).

## Translations (i18n)

The app speaks English, German, Spanish, French, Japanese and Chinese (Simplified and Traditional),
with OAR's own small library on the browser's `Intl` and no dependency.

- **English stays in the code.** `t('composer.send', 'Send')`, `t('composer.editing', 'Editing {name}', { name })`,
  `tp('explorer.files', { one: '{count} file', other: '{count} files' }, { count })` and
  `tHtml(key, english, params)` (params escaped; only `<b> <i> <code> <br>` survive in a value) come from
  `server/public/app/i18n-core.mjs`; the relay's person texts use `tServer(locale, key, english, params)`
  from `server/i18n.mjs`. The English argument is the fallback, so English output never depends on a catalog.
  Formats: `fmtDate`, `fmtNumber`, `fmtPercent`, `fmtBytes`, `fmtRelative`, `fmtList`, `fmtCurrency`. Dates and
  numbers follow `formatLocale(ui, browserLocale)`, which `loadLocale` hands to `setActiveLocale`: in English the
  browser's own locale (as `toLocaleString` did), in another language the browser's tag when it is the same
  language (`de-AT` for German), else the language itself; without a browser locale (the relay), the UI locale.
  Output that is parsed or sent to an agent keeps a fixed locale, marked `// i18n-ignore: <reason>`.
- **Relay errors shown to a person** go through `errorText(err)` from `api-client.js`: the catalog's
  `errors.<code in camelCase>` when the relay's answer has a `code`, else the relay's own English.
- **What is not translated:** anything an agent reads (tool results, injected notes, errors returned to agents),
  logs, thrown internal errors, the `oar` CLI, and every text an agent or pipeline wrote. Protocol values that
  are compared as text (card choice values) stay as they are; translate only OAR's displayed label.
- **Keys** are `<area>.<thing>[.<detail>]`, 2-4 camelCase segments; the first segment is the area's key prefix
  from `server/public/app/i18n/areas.mjs`. A key names meaning, not wording. A key built at run time is declared
  in its area's `dynamicKeys`. Static markup uses `data-i18n="key"`, `data-i18n-html="key"` and
  `data-i18n-attr="title:key;placeholder:key"`; the English stays in the markup.
- **Catalogs:** `server/public/app/i18n/<area>/<lang>.json` (web areas) and `server/i18n/<area>/<lang>.json`
  (relay areas), flat and sorted; `<area>/en.json` is generated, never edited by hand.
  `server/public/app/i18n/dist/<lang>.json` holds one bundle per language, built from all areas: the browser
  fetches only its language's bundle, the relay reads the same files, and the package ships only the bundles.
- **Commands:** `pnpm run i18n:extract [--area <key>]` rewrites en.json from the code and rebuilds the bundles;
  `pnpm run i18n:bundle` rebuilds the bundles; `pnpm run i18n:check` runs the gate
  (`server/public/app/i18n-gate.test.mjs`, also part of `pnpm test`): valid and current catalogs, current bundles,
  one English per key, no stale keys, the same placeholders and tags as English, every key for the languages an
  area lists as `translated`, and, in areas marked `converted`, no English outside `t*()` in their files or pinned
  in their tests (mark a deliberate literal `// i18n-ignore: <reason>`).
- **A merge conflict in `dist/*.json`** is never resolved by hand: take either side, run `pnpm run i18n:bundle`
  and commit its output. `pnpm run land` rebuilds the bundles and stops when they were not current.
- **Tests** pin English through the catalog: `tEn(key, params)` from `server/public/app/i18n-test-helper.mjs`
  (unit tests) or `tests/i18n-en.mjs` (specs) returns the en.json text and throws on a missing key. Tests run in
  English: Playwright pins `locale: 'en-US'`, and unit tests never read the host's locale: they give the
  translator a fixed browser locale, or compare with `Intl`'s own output for the same locale.
- **The setting** is per device (`oar_locale` in the browser's storage: `auto`, the default, follows the browser's
  languages; Settings → Appearance → Language overrides it, and a change reloads the app). The app tells the relay
  the locale of the device in use (`app_settings.ui_locale_last`), which cards, Telegram and push follow.
  `?i18n=pseudo` (or the setting `en-XA`) shows the pseudo-locale, which marks every translated text with `⟦…⟧`
  and lengthens it, to find English left in the code and layouts that clip.

## Browser libraries

The page loads no code from a third-party server. marked, KaTeX (with mhchem and its fonts) and
highlight.js are exact-version devDependencies (`marked`, `katex`, `@highlightjs/cdn-assets`, the
package that holds highlight.js's prebuilt browser files), and `scripts/vendor-browser-libs.mjs`
copies the files the page needs, unchanged, from `node_modules` into `server/public/vendor/<package>@<version>/`
with a `manifest.json` (SHA-256 and the SRI hash `index.html` uses). To upgrade one: `pnpm add -D -E
<package>@<version>`, run `node scripts/vendor-browser-libs.mjs`,
then update the paths and `integrity` values in `index.html` and the vendor entries in
`server/public/sw.js`; `server/vendor-browser-libs.test.mjs` fails until all of them agree.

## Notes

- Do not restart the relay by killing random processes.
- Use the localhost shutdown API for manual relay restart requests.
- Keep exactly one relay listener on port `3333`.
