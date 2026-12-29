# Installing and running OAR

How to install OAR, start the relay, and keep it up to date. This is the detail behind the [README](../README.md#install); the most complete guide is [Getting started on oar.sh](https://oar.sh/docs/getting-started/install/).

## Prerequisites

You need Node.js plus whatever the runtimes you actually use need. Nothing else is required.

| Requirement | Needed for | Notes |
| ----------- | ---------- | ----- |
| Node.js 22.13 or newer | always | The macOS and Linux installer fetches its own copy when yours is missing or too old; the Windows installer only checks. Running the development test suite needs Node 24 (see [DEVELOPING.md](../DEVELOPING.md#node-version)) |
| GitHub Copilot CLI (`copilot`), signed in | Copilot chats; OpenAI (BYOK) and OpenAI Image chats need it installed and run once, not signed in | Install it from **⚙️ Settings → Providers → Copilot** (see [Installing a provider CLI from the relay](providers.md#installing-a-provider-cli-from-the-relay)) or with `npm install -g @github/copilot`, then run `copilot` once in a terminal on the relay host and sign in. On Linux and macOS the Settings install runs GitHub's install script from its main branch, unpinned (`https://raw.githubusercontent.com/github/copilot-cli/main/install.sh`), and puts `copilot` into `~/.local/bin` only after the script printed its own checksum line. A `copilot` installed another way must be on the relay's PATH or in one of the places the relay also looks: `~/.local/bin` and `/usr/local/bin`, on Windows `%APPDATA%\npm`, and, right after an npm install from Settings on Windows, npm's global prefix (`npm prefix -g`). Otherwise Settings shows it as not installed, and Install adds a second copy that shares its login and cache. The relay looks for the CLI's runtime each time such a chat's worker starts, so installing or upgrading the CLI needs no relay restart; without it those chats fail with *Copilot SDK not found* (see [GitHub Copilot](providers.md#github-copilot)). Needs a GitHub Copilot plan that includes Copilot CLI |
| GitHub CLI (`gh`), signed in (optional) | The Copilot card in **Check Usage** | The usage card also accepts a token in `GH_TOKEN` or `GITHUB_TOKEN` |
| OpenAI API key | OpenAI API chats (Codex engine and Claude Code engine), OpenAI (BYOK) and OpenAI Image chats | Entered in **⚙️ Settings → Providers → OpenAI API**, stored in the relay database. OpenAI API chats on the Codex engine run on Codex, which the relay downloads itself when you switch them on, on Linux x64 and Windows x64 (see [Agent SDKs](#agent-sdks)) |
| A Claude login on the relay host | Claude chats | Log in from **⚙️ Settings → Providers → Claude → Relogin** (the panel can install the Claude Code CLI first), or run `claude` once on the host. Turns run on the Claude Code build that comes with the Claude Agent SDK, which the relay downloads itself (see [Agent SDKs](#agent-sdks)), so the CLI is needed for the login, not for the chats (see [Claude](providers.md#claude-agent-sdk)). The relay stores no Claude key |
| The same Claude login, from a claude.ai account with GitHub connected | Claude Cloud chats | The Claude GitHub app must be allowed on each repository a cloud chat works on (see [Claude Cloud](providers.md#claude-cloud)) |
| Cursor API key | Cursor chats | Entered in **⚙️ Settings**, stored in the relay database |
| DeepSeek API key | DeepSeek chats | Entered in **⚙️ Settings**, stored in the relay database. No CLI is needed: the turns run on the Claude Code build that comes with the Claude Agent SDK, which the relay downloads itself (see [DeepSeek](providers.md#deepseek)) |
| The npm registry, once per SDK version | Claude, Claude API, DeepSeek and Cursor chats | The relay downloads these providers' agent SDK when you set one up or start its first chat, with your npm config; it does not work offline (see [Agent SDKs](#agent-sdks)) |
| Grok CLI, signed in | Grok chats | Install it from **⚙️ Settings → Providers → Grok** and sign in there or save an xAI API key in the same tab, or set `XAI_API_KEY` in the relay's environment |
| Google's `agy` CLI, at a version OAR lists, signed in | Gemini (Google AI plan) chats | Install it yourself with Google's installer; OAR never downloads or ships it. Sign in from **⚙️ Settings → Providers → Gemini → Google AI plan (agy)** (see [Gemini (Google AI plan): agy](#gemini-google-ai-plan-agy)) |
| `cloudflared` (optional) | the built-in Cloudflare tunnel | Not included; install it yourself (see [Cloudflare Tunnel](remote-access.md#optional-remote-internet-access-cloudflare-tunnel)) |
| Python 3, make and a C++ compiler | only where better-sqlite3 ships no SQLite binding: Android (Termux), 32-bit ARM, FreeBSD | OAR builds the binding there with `oar build-native` (see [npm](#npm)). On Termux: `pkg install python clang make` |
| Internet access in the browser | nothing: Markdown, code colours and formulas work offline | marked, highlight.js and KaTeX 0.19.1 (with its fonts) come with OAR and the page loads them from the relay itself, with integrity hashes, so neither the browser nor the relay host needs internet access for them |
| tmux (optional) | Linux and macOS | Session workers run in detached tmux sessions. Without tmux they run as plain background processes |

## macOS and Linux

```bash
curl -fsSL oar.sh/install | sh
```

The script looks at what the machine has, prints what it is about to do, and asks once. After a yes it installs OAR, writes the config, makes a relay token (shown once, with the sign-in link: keep it in your password manager), starts the relay, and prints the relay URL with a QR code. Nothing needs root (it refuses to run as root, because OAR installs per user), and everything lands in your home directory:

| The machine has | What the installer does |
| --------------- | ----------------------- |
| Node.js 22.13 or newer whose global npm folder you can write (nvm, fnm, Homebrew, a user prefix) | `npm install -g @oar-sh/oar`, as you would by hand |
| Node.js 22.13 or newer whose global npm folder needs root (a distribution or NodeSource package) | Installs the package into `~/.oar/npm` with your Node.js and puts an `oar` command into `~/.local/bin`. Your npm setup is not changed |
| No Node.js, or an older one | Downloads the current Node.js 24 from nodejs.org into `~/.oar/runtime/node` (checksum verified, about 30 MB), installs the package into `~/.oar/npm` with it, and puts an `oar` command into `~/.local/bin`. Only OAR uses that Node.js; one of your own stays first on `PATH` |

When it puts the command into `~/.local/bin` and that folder is not on your `PATH`, it adds one line to your shell's startup file (`~/.bashrc`, `~/.zshrc`, or `~/.profile`) and says so.

The relay is started as a systemd user service where a systemd user session exists, with lingering enabled, so it is back after a reboot and keeps running while you are logged out. Elsewhere (macOS, containers, WSL without systemd) it is started in the background; after a reboot, `oar start` starts it again.

`--yes` skips the question, for scripts and CI; without a terminal to ask on, the installer stops and says so. `OAR_VERSION=x.y.z` pins a version, `OAR_CHANNEL=beta` follows the beta channel, `OAR_PORT=n` sets the relay port, `OAR_NODE=private` uses OAR's own Node.js even when yours would do, and `OAR_DRY_RUN=1` only prints the plan:

```bash
curl -fsSL oar.sh/install | sh -s -- --yes
curl -fsSL oar.sh/install | OAR_VERSION=0.9.45 OAR_PORT=3400 sh
```

The installer needs `curl` or `wget`, and `tar` when it fetches Node.js. It has no Node.js build for musl systems (Alpine) or for CPUs other than x64 and arm64; there, install Node.js yourself first. Releases before 0.9.8 are installed the same way, but their `oar setup` cannot start the relay: see [Start the relay](#start-the-relay).

Read it before you run it: [oar.sh/install](https://oar.sh/install).

## Windows

```powershell
irm oar.sh/install.ps1 | iex
```

The PowerShell installer (PowerShell 5 or newer) expects Node.js 22.13 or newer to be installed: it checks Node.js, runs `npm install -g @oar-sh/oar`, then `oar setup`. It reads the same `OAR_VERSION`, `OAR_CHANNEL`, and `OAR_DRY_RUN` variables, for example `$env:OAR_VERSION = '0.9.26'` before the command.

## npm

```bash
npm install -g @oar-sh/oar
oar setup
```

`package.json` pins OAR's own dependencies exactly. Their own dependencies come from the package's `npm-shrinkwrap.json` only on npm 11: a registry install there gets exactly the shrinkwrap's versions. npm 12 no longer reads a shrinkwrap, so they come out at the newest versions their ranges allow. On npm 12, or for every package at its pin on any npm, install from the release tarball (below).

Neither OAR nor any of its dependencies has an install script, so npm 12 needs no `--allow-scripts`. The agent SDKs are not in the package: the relay downloads them when a provider needs one (see [Agent SDKs](#agent-sdks)).

better-sqlite3 ships its SQLite binding for Linux, macOS and Windows on x64 and arm64. Anywhere else (Android under Termux, 32-bit ARM, FreeBSD) run `oar build-native` once after the install: it compiles the binding in the installed package and needs Python 3, make and a C++ compiler (on Termux, `pkg install python clang make` first). The relay says so when it starts without one. It builds with the node-gyp that comes with npm; where your npm has none, install it with `npm install -g --ignore-scripts node-gyp` (OAR does not download one itself). `oar update` and the **Update** button build it themselves on those platforms; on the others `oar build-native` has nothing to do. Before they install anything there, they check that node-gyp, Python 3, make (GNU make as `gmake` on FreeBSD) and a C++ compiler are present, and refuse the update with what to install when one is missing. If the build still fails, the new version keeps the binding the relay runs on when it comes with the same better-sqlite3; otherwise the running version is installed again, with its binding, and the update reports that it was not kept. Either way the installed package is one whole version the relay can start on, unless reinstalling the running version fails too; then the update says so and names `oar build-native`. `oar update` and the **Update** button install the new version with `npm install -g --ignore-scripts`: no dependency of OAR needs an install script, so none runs during an update.

### Exact pins from the release tarball

`npm install -g` of a tarball file resolves the ranges afresh, on npm 11 too. From 0.9.52 on, `npm ci` in the unpacked tarball installs every package exactly as its `npm-shrinkwrap.json` pins it (in 0.9.51 and earlier it fails with `EUSAGE`):

```bash
mkdir -p /home/dev/oar && cd /home/dev/oar
npm pack @oar-sh/oar@0.9.52      # or copy in the tarball you have
tar -xzf oar-sh-oar-0.9.52.tgz   # unpacks into ./package
cd package
npm ci --omit=dev --ignore-scripts
ln -s /home/dev/oar/package/bin/oar.js /home/dev/.local/bin/oar
oar setup
```

`oar update` and **Update** install with `npm install -g`; to stay on exact pins, repeat these steps with the new version instead.

## From a git checkout

```bash
git clone https://github.com/oar-sh/oar
cd oar
pnpm install --frozen-lockfile
node bin/oar.js setup   # writes server/config.json and makes a relay token, shown once
pnpm start              # the same as: node server/server.js
```

A checkout installs with pnpm 11.29.1, the version `package.json` pins; `DEVELOPING.md` ("Getting pnpm") says how to install it. Only the checkout needs pnpm: the installers, `npm install -g` and `oar update` use npm as before.

A checkout keeps all of its state inside the repository (`server/config.json`, `server/data/`, `server/uploads/`, `server/logs/`) and never updates itself. It downloads the agent SDKs like a global install, into the same folder (see [Agent SDKs](#agent-sdks)). `node server/server.js --port <port>` overrides the config's port for one run without saving it (`--token <token>` is read on the very first start only, when no relay token is stored yet: it becomes the relay token. Once the relay keeps its token, a `--token` is ignored with a warning, since other processes on the host can read a command line).

You can also write `server/config.json` by hand; every key you leave out takes its default (see the [configuration reference](configuration.md#configuration-reference-serverconfigjson)). It holds no token: the relay keeps its token's hash in its data folder, `node bin/oar.js setup` makes one and shows it once.

```json
{
  "port": 3333,
  "localhostOnly": true
}
```

Development workflows, tests, and relay internals are in [DEVELOPING.md](../DEVELOPING.md).

## Start the relay

*On oar.sh: [First run](https://oar.sh/docs/getting-started/first-run/)*

The macOS and Linux installer starts the relay itself. After a manual install, `oar setup` creates the config and prints the relay URL, but it does not start the relay unless you pass `--start`. `oar` alone, in a terminal, opens a menu with everything below.

**The relay token on a headless install.** `oar setup` in a terminal shows a new relay token once, with its sign-in link: keep it in your password manager. Without a terminal (an installer or a service that runs without one, a script, an agent) no token is printed anywhere: the relay's first start, or `oar setup`, makes one and stores only its hash, because that output goes to log files agents can read. Then, and whenever the token is lost with no browser still signed in, run `oar setup --new-token` in a terminal on the relay host: type NEW, and it shows a new token once and restarts the relay. That is a token rotation: browsers already signed in stay signed in, agents carry on, paired relays that sign in with their own key keep working, and a paired relay of an older version (remote-relay protocol 1) needs the new pairing link. See [Security notes](security.md#no-terminal-no-browser).

- **Any global install:** `oar start` starts the relay in the background (through the systemd user service when one is installed) and prints the relay URL. `oar stop` stops it, `oar restart` restarts it, `oar status` says whether it runs. Both wait for running turns, under the service too; `--now` does not wait (see below).
- **At boot or sign-in:** `oar service install`. On Linux that writes and enables a systemd user service (`~/.config/systemd/user/oar.service`) and enables lingering, so the relay is back after a reboot and keeps running while you are logged out (if lingering cannot be enabled, the service starts at your next login and stops when you log out; `oar service status` says when lingering is off). It starts the relay now, unless one started by hand is still busy; the service then takes over once that one has stopped (`oar start`) or at the next boot. The unit carries the `PATH` of the shell that ran the command, plus `~/.local/bin`, so the relay's sessions find the tools you have: run it from a login shell of your own, not from inside an agent session. It runs the Node that ran the command; after your `PATH` or your Node changed, run it again, then restart the service: `oar restart --now` (a running service is not restarted by the install). The relay's output goes to the journal (`journalctl --user -u oar`), and to `relay-console.log` in the log folder as always. A crash of the relay is relaunched by its own supervisor; after the third crash in 10 minutes systemd starts it again after 2 seconds, then with longer waits up to 5 minutes, and keeps trying (systemd before 254: every 10 seconds). Settings of your own (an environment variable, a memory limit) go in `~/.config/systemd/user/oar.service.d/*.conf`: OAR never writes or deletes those, and `oar service status` lists them. The unit is OAR's own while it is exactly what this version, or 0.9.19, writes for this install; one edited by hand, written by hand, or written for another install (another checkout, the global install beside a checkout) is hand-made: `oar service install`, `remove`, `oar setup --start` and `oar autostart` leave it as it is and name it, and `--replace` replaces (or removes) it, keeping a copy as `oar.service.bak` (numbered when one is there). In a git checkout, `node bin/oar.js service install` installs the same service for the checkout: it runs `node server/server.js` in the checkout, on the checkout's `server/config.json`, data and logs, as `npm start` does (`COPILOT_WEB_RELAY_*` set in the shell is not carried over; put it in a drop-in), and `node bin/oar.js start`, `stop`, `restart` and `status` go through it. On Windows it switches on the same autostart as **⚙️ Settings → General → Autostart (Windows)** → *At sign-in*. On Windows, `oar autostart signin|boot|off` picks the mode, as `oar setup` asks for it: *at boot* (*At system startup* in the web UI) runs the relay headless before anyone signs in and needs one admin confirmation, to switch it on and to switch it off; a declined prompt changes nothing. The prompt appears on the PC's own desktop and is waited for 2 minutes: unanswered by then, the switch is reported as failed, and a prompt confirmed later still runs the switch, so check with `oar autostart status`. A boot task counts as OAR's own only while it is exactly the one OAR registers (the account, the run level, its one action and one boot trigger, its settings); one changed in any of these is hand-made. If the switch itself fails, it puts back the tasks it deleted from their copies (`<task>.task.xml.bak` in `%APPDATA%\oar`) and keeps the copies. OAR changes only entries it generated, in the web UI as in `oar autostart`: a Startup entry, boot task or launcher edited by hand, or one left by another OAR install, is never deleted or written over, and while one would stay beside the new mode or be replaced by it, switching changes nothing and names it. `oar autostart <mode> --replace` replaces them, keeping a copy of each as `<name>.bak` (a launcher's beside it; a task's exported XML, which `schtasks /create /xml` takes back, and a Startup entry's in `%APPDATA%\oar`, since Windows would open a copy left in the Startup folder at sign-in). Both start the relay on the same config, data and logs as `oar start`, and both wait up to 5 minutes for the `%TEMP%` folder and the drive of the data folder, for example a RAM disk that mounts late; after that they start the relay anyway and write a line naming what is still missing to `oar-web-relay-launcher.log` (at system startup) or `oar-web-relay.log` (at sign-in) in `%APPDATA%\oar`. A data folder on a network share is not waited for. `oar service remove` takes it out again. Not available on macOS yet, nor on a Linux without a systemd user session (containers, WSL without systemd): use `oar start` there.

**Restarts and running work.** Session workers are processes of their own. A restart or stop (**🌄 Restart web relay**, the **Update** button, `oar update`, `oar restart`, `oar stop`, and a restart by `oar setup`) waits for running turns, unless you choose **Restart now** or pass `--now`, and the workers keep running through it, background tasks included. That holds under the systemd service too: the relay asks systemd to restart the whole service once its turns are done, so the new relay runs the code on disk, and a stop leaves the unit enabled (it starts again at the next boot, or with `oar start`). The relay starts its session workers outside the service (`systemd-run --user --scope`), so stopping or restarting the service does not end them; a worker on a tmux server or in a process started before 0.9.20 is still inside the service and stops at its first full restart. Under the service, `oar stop --now` and `oar restart --now` go through `systemctl --user` at once, and so do `oar stop` and `oar restart` when the relay does not answer: running turns end. Without the service, `--now` asks the relay not to wait, as **Restart now** does.

To run the relay of a global install in the foreground, start the server the way the systemd unit does:

```bash
COPILOT_WEB_RELAY_CONFIG="$HOME/.oar/config.json" \
COPILOT_WEB_RELAY_DATA_DIR="$HOME/.oar/data" \
COPILOT_WEB_RELAY_LOG_DIR="$HOME/.oar/logs" \
node "$(npm root -g)/@oar-sh/oar/server/server.js"
```

On Windows, point the same three variables at `%APPDATA%\oar\config.json`, `%APPDATA%\oar\data`, and `%APPDATA%\oar\logs`. The directory you start it from becomes the default working directory for new sessions.

Then open the URL that `oar setup` printed (`oar url` prints it again). With access set to this machine only (the default, `localhostOnly` in the config) that is `http://localhost:3333/` on the relay host; reach it from other devices through a [tunnel](remote-access.md), or switch on LAN access with `oar setup --lan`, which also prints a QR code for your phone. The URL `oar setup` shows with a new token carries it once (`?token=…`); after that, the relay keeps the browser signed in with an HttpOnly cookie. `oar url` prints the address without a token: the relay keeps only its hash.

## The `oar` command

*On oar.sh: [The oar command](https://oar.sh/docs/reference/oar-command/)*

| Command | What it does |
| ------- | ------------ |
| `oar` | In a terminal: a menu with the relay's status (running, on hold, not answering or stopped, version, URL, port, access, service) and an entry for each command below; arrow keys or digits, Enter, `q`. Without a terminal: the status and the usage |
| `oar start [--force]` | Starts the relay in the background, through the systemd user service when one is installed, and prints the relay URL. A relay that is already running is left alone. A git checkout starts only through its service (`node bin/oar.js service install`); without one it uses `npm start`. Beside an older relay that runs it refuses: restart that relay with this `oar` instead (`--force` starts anyway; see [Version check](#version-check)) |
| `oar stop [--now] [--yes]` | Stops the relay once no turn is running. Under the systemd service it goes through the relay (the unit stays enabled); `--now` and a relay that does not answer go to `systemctl --user stop oar` at once, which ends running turns. Without the service `oar` asks the relay with its own agent token straight over loopback, and `--now` asks it not to wait. `--now` asks y/N on a terminal; without a terminal it needs `--yes` and is refused without it |
| `oar restart [--now] [--yes]` | Restarts a running relay once no turn is running, or starts a stopped one; under the systemd service the relay hands the restart to systemd, which starts the service afresh. `--now` does not wait: under the service `systemctl --user restart oar` (its restart backoff cleared first), without it the relay restarts at once; either way running turns end. `--now` asks y/N on a terminal and needs `--yes` without one. Under the service a relay that does not answer is restarted through systemctl |
| `oar agent-token` | Prints an agent token (`oara1_…`) for scripts on the relay host: `Authorization: Bearer <token>` opens the routes agents may use (relay_tool, which prompts sessions, a queued restart, changes to its own session and the ones it started, …), never the person's. It prompts a session with relay_tool `send`; a direct `POST /api/message` only while Settings → Security → **Direct prompts from host scripts** is on (off by default). It is not the relay token, which no file holds. Inside a session `OAR_AGENT_TOKEN` is set already |
| `oar status` | Says whether the relay runs, on which port and with which access, and whether the service is installed. It shows this `oar`'s version and schema, and the running relay's (or, while none answers, the schema the database was written with, read without changing it), with a warning when they do not match (see [Version check](#version-check)). It only reads: it starts nothing and writes or removes no file, the relay's lock included. The states and their exit codes: **running** (0); **running, on hold** (0: the relay accepts nothing new while its storage fails, reading works); **not answering** (4: a live process holds the relay's lock, but its status call times out or is refused, as while it starts, recovers, or fails to start over and over; it prints the process id, how long ago it started and the path of its `relay-console.log`); **stopped** (3: no live process holds the lock and nothing answers; a lock a crash left is reported as stopped and left in place); **port taken** (3: another program, or a relay with another token, answers on the port); **not set up** (3) |
| `oar url` | Prints the relay URL, without a token (sign in with the one from your password manager). With LAN access it also prints a QR code; with access for this machine only it says how to get phone access instead. When the running relay reports a tunnel address, that address and its QR code follow |
| `oar url --sign-in` | Prints a sign-in link and its QR code that sign one browser in, once, within 10 minutes, without the relay token: for the address a phone reaches (the tunnel, else the LAN address, else this machine's, said so), with the time it stops working. It asks the running relay (straight over loopback, with the `oar` command's own agent token) and works only in a terminal: it refuses without one on stdin and stdout (`--yes` does not change that), with `OAR_AGENT_TOKEN` set (an agent's shell), and when the relay is not running. A new link replaces the one before it, which then no longer works. The relay makes at most 3 such links in 10 minutes, and every other signed-in browser is told of the new sign-in "via the terminal" ([security notes](security.md)) |
| `oar setup` | Creates or updates the config. In a terminal it asks, showing the current value (Enter keeps it): a new relay token (you type NEW to confirm; the old one stops working, signed-in browsers stay signed in, agents carry on, paired relays with a key of their own keep working), access (this machine only, or LAN), the port and, on Windows, the autostart mode (at sign-in, at boot, or off; see `oar autostart`). Options answer without a question: `--port <port>`, `--lan` or `--local`, `--new-token`, `--autostart signin|boot|off`; `--defaults` keeps everything of an existing config and gives a new one access for this machine only and the first free port from 3333 on. A port must be free, unless the install's own running relay holds it. When the token (`--new-token` needs a terminal and NEW typed; the new token is shown once), the port or the access changed while the relay runs, setup restarts it like `oar restart` (in a terminal it asks first) and waits until it answers with the new settings. `--start` (global installs, used by the installer) also installs the service where a systemd user session exists and starts the relay. `--migrate-from <dir>` copies the relay state of a pre-rename git checkout at `<dir>` (database, config, uploads, logs) into the OAR state root and says what it copied, or why it copied nothing; it runs even after the installer's own migration, and the same `<dir>` again only says it is already migrated. The source is never changed (links in it are copied as what they point to, links inside its folders are skipped and listed), and a relay still running from it blocks the copy. Nothing in the state root is overwritten: a `config.json` already there is kept. The empty database the installer's relay created on its first start (no conversations, no messages) is moved into `backups/<time>/` first, once that relay is stopped (`oar stop`); a database with conversations makes it refuse: move the state root's `data/` folder aside yourself if the checkout's state should replace it. While it copies a database it holds the relay's lock, so no relay starts on it meanwhile. A refused migration stops `oar setup` with exit code 1 |
| `oar service install` \| `remove` \| `status` `[--replace]` | Starts the relay at boot or sign-in: a systemd user service on Linux (at boot with lingering, else at login), also for a git checkout (`node bin/oar.js service …`), the sign-in autostart on Windows. `status` names the unit, whether OAR wrote it for this install or it is hand-made, and its drop-ins. A hand-made unit, or another install's, is left as it is; `--replace` replaces or removes it, keeping a copy. See [Start the relay](#start-the-relay) |
| `oar autostart signin` \| `boot` \| `off` \| `status` | Windows: switches how the relay starts, at sign-in (Startup folder), at boot before anyone signs in (a scheduled task; one admin confirmation to switch it on or off, asked for by this command itself), or not at all, and removes the other mode's entry. `status` prints the mode and each entry, saying whether OAR generated it or it is hand-made, and which other OAR install a stale one starts; hand-made entries are only changed with `--replace`, which keeps a copy of each. On Linux it is `oar service` (`signin` and `boot` install the service, `off` removes it); elsewhere it says it is not supported |
| `oar uninstall [--purge] [--yes]` | Asks y/N first on a terminal (without one it needs `--yes`). Stops the relay, removes the autostart entries OAR generated (hand-made ones stay and are named) and the Copilot CLI extension wrapper an earlier version wrote, then removes the package (`npm uninstall -g @oar-sh/oar`, run once `oar` has ended). The data stays; see [Uninstalling](#uninstalling) |
| `oar doctor` | Prints the version, Node.js, install mode, state root, config path, port, whether an owner token is set (stored as a hash), the tunnel mode and whether the `cloudflared` it needs is installed, the database file in use (`oar.db`, or `copilot.db` on installs from before 0.9.20) with its size, the backup folder with this relay's backups, the last backup's result and the other files there (not rotated), which provider CLIs (`copilot`, `claude`, `grok`) answer, and the agent SDKs: their folder and, per SDK, the pinned version, the installed one and its state. It changes nothing |
| `oar sdk` \| `oar sdk install claude\|cursor\|koffi [--reinstall]` | `oar sdk` prints the agent SDK lines of `oar doctor`. `oar sdk install` downloads one SDK (`koffi`: the Windows helper) into the SDK folder without the relay, for a host whose web UI is the problem, and prints npm's output; `--reinstall` installs a ready one again. Exit code 1 when it does not end ready (see [Agent SDKs](#agent-sdks)) |
| `oar backup [--reason <text>]` | Copies the database into the backup folder while the relay runs, as `oar-<version>-<time>-<reason>.db` (`manual` without `--reason`; the reason is cut down to letters, digits and dashes). The copy counts toward `dbBackups.keep`, like the one the relay makes before a new version's first start. It never creates a database. Exit code 1 when no copy could be made, 0 for a copy or a skip (a full disk, a guarded folder), which it says |
| `oar update [--beta] [--to X.Y.Z]` | Global installs: looks up the newest release of your channel in `https://oar.sh/latest.json` (`--beta` for the beta channel), installs it with `npm install -g` (the npm of the Node.js that runs `oar`, into the folder the package is installed in), and asks a running relay to restart once no turn is running. It also removes the Copilot CLI extension wrapper an earlier version wrote into `~/.copilot/extensions/web-relay/`, which would fail on every start of the Copilot CLI now that the extension is gone (one of another install whose extension is still there, or one edited by hand, stays). `--to X.Y.Z` installs that version straight from npm, which works even when `OAR_NO_UPDATE_CHECK=1` blocks the lookup |
| `oar --version`, `oar help` | Prints the version, or the usage. An unknown command or option prints the usage and exits with code 2; so do `oar copilot` and `oar -- <args>`, which earlier versions had, with a line that says the command was removed |

### Version check

Before each command `oar` compares itself with the relay: with the running relay's version and schema, or, when none answers, with the schema version stamped in the database (read from the file's header, or by SQLite read-only while a `-wal` or `-journal` file lies beside it, or beside the file a linked `oar.db` points to, which is the file SQLite opens, here and in the relay, on Windows too; a `-wal` with changes left beside such a link while none with changes lies beside its target, from an earlier relay on Windows, stops `start`, `restart`, `update` and the relay's own start with code 78, until the previous version has started once to write it in or the `-wal` (and `-shm`) have moved beside the target; nothing is written, a missing database is not created, one that cannot be read is reported and not compared). A git checkout compares schemas only, since its package version lags its commits.

- An `oar` **older** than the relay's or the database's schema refuses `start`, `restart`, `update`, `backup`, `setup`, `service`, `autostart`, `uninstall`, `build-native` and `sdk`. It exits with code 78 and `CLI_VERSION_MISMATCH` and names both versions and the path of this `oar`. There is no override: use the `oar` that came with the relay, or install this one again with the npm of its own Node.js (`npm install -g @oar-sh/oar`; in a checkout, `git pull`) (see [Another oar on this machine](troubleshooting.md#another-oar-on-this-machine)).
- An `oar` **newer** than the running relay refuses only `start`, which would run a second relay beside it (`--force` starts anyway). `restart` and `update` go on: they are how the relay gets to the new version. On a stopped relay with an older database, `start` runs as usual and the relay migrates the database.
- A relay of an older OAR that holds its lock (one without a format) while it does not answer, and whose process is alive, counts as an older running relay: `start` (`--force` too), `restart` and `update` refuse with code 78 and `CLI_VERSION_MISMATCH`, name its process and lock file and leave the lock alone. The database is still compared: an `oar` older than its schema refuses the other gated commands too. Stop that relay with the `oar` that started it; if the process is no relay, remove the lock file.
- Every other mismatch, and every other command (`status`, `stop`, `url`, `agent-token`, `doctor`, `help`, `--version`, the menu), shows one warning line and goes on: a command prints it on stderr, `oar status` among its own lines on stdout, the menu in its header. The menu checks each entry when you choose it. An `oar` that cannot read its own schema version says so in that line and compares nothing.

## Where OAR keeps its files

*On oar.sh: [Files and folders](https://oar.sh/docs/reference/files-and-folders/)*

A global install keeps its state in `~/.oar` (`%APPDATA%\oar` on Windows; `OAR_STATE_ROOT` moves it): `config.json`, `data/` (the database, `oar.db`, or `copilot.db` on installs from before 0.9.20, and uploads), `backups/` (the relay's database backups, `oar-<version>-<time>-<reason>.db` with the time in UTC, the last two kept; earlier hand-made ones and `MIGRATION.md` stay there untouched), and `logs/` (`relay-console.log`, a copy of the relay's console; `server.log` and `server-err.log` when `oar` started the relay in the background; and a `worker-<session>.log` per Node session worker), and `sdks/` (the agent SDKs the relay downloaded; `OAR_SDK_DIR` moves it, see [Agent SDKs](#agent-sdks)). Under the systemd service the relay's output goes to the journal instead of `server.log`: `journalctl --user -u oar` (`relay-console.log` is written as always). `npm install -g` updates never touch it. The macOS and Linux installer may add two folders there that are not state: `npm/` (the package, when npm's own global folder was not writable) and `runtime/node/` (OAR's own Node.js, when the machine had none new enough). A git checkout uses `server/config.json`, `server/data/`, `server/backups/`, `server/uploads/`, and `server/logs/` instead.

`COPILOT_WEB_RELAY_CONFIG`, `COPILOT_WEB_RELAY_DATA_DIR`, and `COPILOT_WEB_RELAY_LOG_DIR` override the config file, the data directory, and the log directory. `oar doctor` prints the paths in use.

## Agent SDKs

Claude, Claude API and DeepSeek chats run on the Claude Agent SDK, Cursor chats on the Cursor SDK, OpenAI API chats on OpenAI's Codex (`@openai/codex`), and Claude Code engine chats on the Claude Agent SDK and the OpenAI SDK. None comes in the package: the relay downloads the SDK a provider needs from the npm registry, at the exact version this release of OAR pins. Providers you never use cost no download and no disk space. Copilot and OpenAI (BYOK) chats need nothing downloaded: they run on the SDK that comes with the Copilot CLI. Claude Cloud and Grok need no SDK either.

**When the relay downloads an SDK.** Always in the background:

- when you set its provider up: a Claude login, or Claude, Claude API, DeepSeek or Cursor switched on or given a key in **⚙️ Settings → Providers**, or an OpenAI API switch turned on (the Codex engine's switch installs Codex, the Claude Code engine's the SDKs its chats need; saving the key alone downloads nothing), or **Install** on the Codex row of **⚙️ Settings → Providers → Codex** for Codex on the ChatGPT plan (the same install);
- at the first chat of a provider whose SDK is missing. The chat opens at once and shows *⏳ Installing the Claude Agent SDK on the relay host, once for this version* (or the Cursor SDK); your message waits in the queue and is delivered when the install ends. If the install fails, the chat shows the cause and the message stays queued until a **Retry** in Settings, or the automatic retry, installs the SDK, which delivers it;
- when the relay starts, for each provider in use (switched on, logged in, or with a conversation that is not archived). After an update these are the new release's versions, so the first Claude or Cursor chat after an update may wait for this one-time download. The relay is up meanwhile; the start never waits for it.

**Watching and retrying.** The Claude, Claude API, DeepSeek and Cursor tabs in **⚙️ Settings → Providers** each have a row for their SDK: its state, the pinned and the installed version, the install log, and **Install**, **Cancel**, **Retry** or **Reinstall**. An install's progress (npm's output, the bytes it downloads) is checked every 15 seconds: 5 minutes without any counts as a network failure. An install takes at most 2 hours, which is enough for the Claude SDK (the largest) on a link down to about 0.4 Mbit/s. A download that fails for want of a connection, or stalls like that, is tried again after 1, 5 and 15 minutes; any other failure waits for **Retry** or the next relay start. While a provider's install has failed, its chats show a note with the cause and the Settings tab, and the message stays queued until the SDK is installed (see [Troubleshooting](troubleshooting.md)). On a headless host, `oar sdk` and `oar doctor` show the folder and, per SDK, the pinned version, the installed one and its state, and `oar sdk install claude|cursor|koffi` installs one without the relay (see [The `oar` command](#the-oar-command)).

**Network.** OAR does not work offline for these providers: it needs the npm registry once per SDK version. The download runs the npm next to the relay's Node.js with your npm config, so a registry mirror, a proxy, `cafile`, npm's cache and its `offline` and `prefer-offline` settings apply. npm settings that only a parent process put into the relay's environment, other than these, are left out.

**Disk space.** The SDKs live in `sdks/<sdk>/<version>-<hash>/` in the state root (`~/.oar/sdks`, `%APPDATA%\oar\sdks` on Windows). `OAR_SDK_DIR` moves that folder; on Windows (only there) it must be a local folder, not a network path, and at most 120 characters long. The Claude Agent SDK takes about 360–370 MB on Windows and Linux x64 and about 345–350 MB on macOS arm64, most of it the Claude Code binary in its platform package; the Cursor SDK takes 40–50 MB, the OpenAI SDK about 35 MB (plain JavaScript, every platform), Codex only its own platform's package, the Windows helper (Windows only) about 3 MB. The relay keeps the pinned version and the one before it, and any folder a running session still uses; older ones are deleted at the next start or install, so after an update an SDK can take twice its size for a while. `oar uninstall` leaves the folder with the rest of the state root; `--purge` deletes it with the state root, but a folder that `OAR_SDK_DIR` puts outside the state root stays: delete it yourself.

**What is installed.** Each SDK, and the Windows helper, is installed with `npm ci` from a lockfile that comes with OAR, at exact versions and with npm's scripts disabled, into a new folder that is moved into place once it is complete. The package ships each pin as `server/agent-sdks/<sdk>/pin.json` and `pin-lock.json` (not as `package.json` and `package-lock.json`, which dependency scanners would read as OAR's own dependencies); the relay writes them into the new folder as `package.json` and `package-lock.json` for `npm ci`. A folder counts as installed only when the marker file written last lists its files with their sizes and they match; a half-finished or damaged one is installed again.

**The Windows helper.** On Windows the relay's check that only one relay runs per data folder reads process start times through koffi, which is downloaded on demand too (only on Windows, at every start while it is missing). Its row is **⚙️ Settings → General → This computer → Windows helper**. Like the SDKs, it is installed without scripts: its native binary comes prebuilt in koffi's platform package (`@koromix/koffi-win32-x64` or `-arm64`), which npm picks by itself. Until koffi is there, the check falls back to a simpler test: a lock whose owner's start time is unknown is taken as stale when it was written before the last boot, or when its process id now belongs to a program other than Node.js. The start after koffi arrived has the full check again.

**Platforms.** An SDK is there only where its vendor publishes a build. Without one, the provider's row says *Not available on this platform* and nothing is retried. In the table, *has a build* means the vendor publishes one and npm picks it for that platform; the on-demand install was not tried there yet.

| Platform | Claude Agent SDK | Cursor SDK | Codex |
| -------- | ---------------- | ---------- | ----- |
| Windows x64 | tested with a turn | has a build | supported |
| Linux x64 (glibc) | tested: installs, and its Claude Code binary runs | has a build | supported |
| Linux arm64 (glibc) | tested in a proot Debian: installs and loads, and a turn ran on the host's Claude Code CLI | tested: installs and loads | not supported yet |
| macOS arm64 and x64 | has a build | has a build | not supported yet |
| Linux with musl (Alpine) | has a build | no musl build: npm installs the glibc one, untested | not supported |
| Windows arm64 | has a build | not available | not supported yet |
| Android (Termux), 32-bit ARM, FreeBSD | not available | not available | not available |

Codex runs only where OAR's list holds the sha256 of that platform's Codex binary; on any other platform an OpenAI API chat on the Codex engine does not start and says so.

On Android, run OAR inside a Debian under proot (for example with `proot-distro`), which counts as Linux arm64.

**From a git checkout.** A checkout's relay downloads and uses the SDKs like a global install, in the same `sdks/` folder of the state root unless `OAR_SDK_DIR` names another: `pnpm install` in the checkout does not install them. The first chat for a provider downloads its SDK, or run `node bin/oar.js sdk install claude` (or `cursor`) beforehand. The checkout's unit tests use a folder of their own, filled with `pnpm run test:sdks` (see `DEVELOPING.md`).

## Gemini (Google AI plan): agy

Gemini (Google AI plan) chats run Google's `agy` CLI, an external program that you install; it is not an SDK the relay downloads, and OAR's package does not contain it. Install it as the user the relay runs as, with Google's installer, from Google's [install page](https://antigravity.google/docs/install.md):

- macOS and Linux: `curl -fsSL https://antigravity.google/cli/install.sh | bash`
- Windows (PowerShell): `irm https://antigravity.google/cli/install.ps1 | iex`

Exact versions are on the official [releases page](https://github.com/google-antigravity/antigravity-cli/releases). Take agy from nowhere else: fake installers have carried malware. Then sign in from Settings (see [Gemini (Google AI plan)](providers.md#gemini-google-ai-plan)).

**Where OAR looks.** The **agy path** in **⚙️ Settings → Providers → Gemini → Google AI plan (agy)** when you set one (an absolute path to the file; nothing else is tried then); otherwise the installer's location (`~/.local/bin/agy`, on Windows `%LOCALAPPDATA%\agy\bin\agy.exe`); then the relay's PATH. A link is followed to the real file.

**The version allow-list.** OAR runs only agy builds it lists by exact version, per platform, with the SHA-256 of the binary; no ranges, no "latest". This release lists **agy 1.6.4**, with a verified binary for **Linux x64** and **Windows x64**. On other platforms (macOS, Linux arm64, Windows arm64) the section says that OAR has no verified agy build for that platform yet. Before every start of agy OAR checks, and refuses on any miss:

1. The file and its folder belong to the relay's user or to root (on Windows also SYSTEM, Administrators or TrustedInstaller), and no other user can write them (`gemini-plan.agy_writable`).
2. The file is executable for the relay's user (`gemini-plan.agy_not_executable`).
3. Its SHA-256 is the listed one for this platform (`gemini-plan.agy_hash`). The hash is computed again whenever the file is replaced or its size or times change.
4. On Linux, the processor has the instructions the build needs (`gemini-plan.cpu_unsupported`): agy 1.6.4 for Linux x64 needs PCLMUL, POPCNT, SSSE3 and CMPXCHG16B among others, which older x86-64 processors lack. Elsewhere agy stopping at start for that reason is reported with the same code.
5. After the start, agy's own version answer is the listed version, on ACP protocol 1 (`gemini-plan.agy_unsupported`).

OAR sets `AGY_CLI_DISABLE_AUTO_UPDATE=true` for every agy it starts and never runs `agy update`. If agy is updated anyway (by you, by its installer, or in the background), the hash no longer matches and agy is refused until an OAR release lists that version. A running chat keeps the agy it started with. See [Troubleshooting](troubleshooting.md#gemini-google-ai-plan) for each refusal.

**Read-only pinned copy (off by default).** **Run a read-only pinned copy of agy** makes OAR copy the verified file into `gemini-plan/bin/<version>-<platform>/` in the relay's data folder, file and folder read-only (on Windows also an ACL that gives the relay's user read and execute only), and run that copy. An update of your install then cannot change what OAR runs. It is off by default because it copies Google's program, which Google's terms do not clearly allow.

**Its files.** agy keeps its sign-in, settings and conversations in `gemini-plan/home/` in the relay's data folder (readable by the relay's user only), or the sign-in in the system keyring where there is one. OAR never reads that folder, and backups and moves of OAR's state leave it out: on another machine you sign in again. `gemini-plan/probe/` is the empty folder the sign-in check runs in.

## Updating

*On oar.sh: [Updates](https://oar.sh/docs/updates/)*

- **Global install:** **⚙️ Settings → General → Check for updates** shows a newer release with an **Update** button, which installs it with npm and restarts the relay once no turn is running. `oar update` does the same from a terminal. Automatic checks are opt-in: **Check for updates automatically** asks oar.sh about twice a day. `OAR_NO_UPDATE_CHECK=1` in the relay's environment blocks every check, manual ones included. A release that pins newer agent SDKs downloads them when the new relay starts, in the background, so the first Claude or Cursor chat after the update may wait for that (see [Agent SDKs](#agent-sdks)); sessions that were running before keep the SDK they started with.
- **Git checkout:** `git pull`, then `pnpm install --frozen-lockfile`, then restart the relay (**🌄 Restart web relay** in the conversation's **︙** menu).
- **From 0.9.26 or older: stop and start the relay once.** The restart after an update replaces the relay's runtime, not the process that watches it (its supervisor), which keeps running the version and the command line it was started with. How to start the new one, by install:
  - under the systemd user service (a global install or a git checkout, on Linux): nothing more; the restart after the update restarts the whole service;
  - a global install started with `oar start`, and Termux: `oar stop`, then `oar start`, once;
  - Windows, at sign-in or at boot (the scheduled task): stop the relay and start it once (`oar stop`, then `oar start`; or sign out and in again, or start it from the autostart entry).

  Do it before you generate a new token, above all for a relay started by `oar copilot` of an earlier version or with a manual `--token` (`node server/server.js --token …`): its supervisor still has the relay token on its command line, where other programs can read it, and the relay shows a notice saying so until it is stopped and started. The new supervisor passes no `--token` on, and the relay never takes that old token back: once `relay-secrets.json` exists, a `--token` is ignored with a warning.
- **Going back to 0.9.26 or older** after this version: the old version reads its token from `config.json`, which holds none any more, so it answers 401 until you run `oar setup --new-token` there. When you then update again, that token (back in `config.json`) becomes the relay token: the web UI says *The relay token was changed outside OAR* (dismiss it if this was you), and the token you had made before going back no longer works. See [Troubleshooting](troubleshooting.md).
- **Going back to 0.9.26 or older with paired relays:** remove every paired relay in **⚙️ Settings → Relays** first, and pair again after going back. The older version cannot use the keys paired relays now sign in with, and it sends its own relay token to every paired relay it reads as using that token, once a minute. This version stores its keyed and tokenless pairings so that 0.9.26 sends a fixed placeholder there instead, which the other relay refuses (the row shows *unauthorized*); an entry edited by hand, or written by a build from before that change, would still get the token.
- **From 0.9.13 or older:** a relay before 0.9.14 could keep its database, uploads and config inside the package folder, which `npm install -g` deletes. 0.9.14 to 0.9.22 copied them out during the install; 0.9.23 and later no longer do. Before you update, copy `data/`, `uploads/` and `config.json` from the installed package's `server` folder (`npm root -g`, then `@oar-sh/oar/server`) into a new folder under `rescued-package-data` in the data folder, for example `~/.oar/data/rescued-package-data/before-update/` (`%APPDATA%\oar\data\rescued-package-data\before-update\` on Windows). The first start of the new version takes them over, as it did the copies the install made.

The first start of a new version (in a checkout: of a new commit) copies the database into the backup folder before that version's migrations, and keeps the last two (`dbBackups` in [the configuration](configuration.md)). The in-app update says before it installs whether that copy will be made, or why not (a full disk). To go back, see [Restore a database backup](troubleshooting.md#restore-a-database-backup).

## Uninstalling

`oar uninstall` removes a global install and keeps your data:

1. It stops the relay (waiting for running turns; a relay still busy ends the command, and nothing else is changed). A relay that holds its lock without answering, while it brings over a database or starts, also ends the command: run it again once `oar status` says the relay runs.
2. It removes the autostart entries OAR generated: the boot task and its launcher (one admin confirmation), the Startup entry, or the systemd unit, and the Copilot CLI extension wrapper an earlier version wrote for this install. An entry or wrapper edited or made by hand, or one of another install, is left as it is and named.
3. It starts `npm uninstall -g @oar-sh/oar` in the background, which runs once `oar` has ended, and writes its outcome to `oar-uninstall.log` in the OAR `logs` folder. Session workers keep running when the relay stops: npm cannot remove the files a running program holds and leaves them in a hidden `.oar-*` folder beside where the package was. `oar uninstall` names those programs, the log names the folder; delete it once they have ended, at the latest after a reboot.

Your config, database, uploads and logs stay in the state root (`~/.oar`, `%APPDATA%\oar`), and the command prints where. A later install picks them up again. If a step fails, the command stops and says what it has done and what is left; run it again once that is sorted out.

`oar uninstall --purge` also deletes the state root, the database backups in its `backups/` folder and the downloaded agent SDKs in `sdks/` included, after you type `delete`. An SDK folder that `OAR_SDK_DIR` puts outside the state root is not deleted; remove it yourself. Some folders each need a yes of their own: the state root when it lies inside a git checkout, `rescued-package-data` (data an earlier version kept inside its package), and a data folder outside the state root (`dataDir` in the config, or `COPILOT_WEB_RELAY_DATA_DIR`). Whatever you type, `--purge` refuses a state root that is a drive root, your home folder or a folder above it (`C:\Users`), a system folder or a folder above one, a git checkout, or a folder without an OAR config or database in it; such an extra folder is not offered either. With `--purge` the npm log goes to the temp folder.
