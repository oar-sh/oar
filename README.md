<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="server/public/app-icon.svg">
    <img src="server/public/app-icon-light.svg" alt="The OAR logo: an otter standing upright" width="120" height="120">
  </picture>
</p>

# OAR — Open Agent Relay

Drive the coding agents on your machine from any browser (phone, tablet, or a second computer) through a web relay you host yourself.

```bash
curl -fsSL oar.sh/install | sh
```

On Windows, run `irm oar.sh/install.ps1 | iex` in PowerShell. Other ways to install are under [Install](#install). Landing page: [oar.sh](https://oar.sh); the complete guide: [oar.sh/docs](https://oar.sh/docs/).

## What OAR does

Coding agents such as GitHub Copilot, Claude Code, Cursor, Grok and DeepSeek usually live in a terminal. OAR puts them into a chat you can open anywhere: start a task at your desk, follow it from the sofa, answer the agent's question from your phone. The agents keep running on your own computer, with your files and your logins; OAR passes the conversation back and forth.

```mermaid
flowchart LR
  subgraph devices["Your devices"]
    phone["📱 Phone"]
    browser["💻 Browser"]
  end
  subgraph host["Your computer"]
    relay["OAR relay<br/>chats, queue, history, files"]
    agents["Copilot · OpenAI · Claude · Claude API<br/>Cursor · Grok · DeepSeek"]
  end
  cloud["☁️ Claude Cloud<br/>sandbox at Anthropic"]
  phone <--> relay
  browser <--> relay
  relay <--> agents
  relay <--> cloud
```

- **Eleven runtimes, one chat**: you pick the agent per conversation, and all of them share the same chat, queue, history, file browser, and question cards ([Runtimes](#runtimes)).
- **Yours**: the relay runs on your hardware, answers only on this machine until you change that, and collects no telemetry ([Security notes](#security-notes)).
- **Under active development**: expect occasional rough edges, and some provider SDK features that are missing or incomplete.

## In action

<table>
<tr>
<td width="42%" rowspan="4" valign="top">
<a href="https://oar.sh/assets/shots/mobile-session.png?v=0.9.45"><picture><source media="(prefers-color-scheme: light)" srcset="https://oar.sh/assets/shots/mobile-session.light.png?v=0.9.45"><img src="https://oar.sh/assets/shots/mobile-session.png?v=0.9.45" alt="OAR on a phone: a finished agent turn in a conversation, with the composer below"></picture></a>
<br><sub>On a phone: the same conversations, installable as an app.</sub>
</td>
<td width="58%" valign="top">
<a href="https://oar.sh/assets/shots/agents-overview.png?v=0.9.45"><picture><source media="(prefers-color-scheme: light)" srcset="https://oar.sh/assets/shots/agents-overview.light.png?v=0.9.45"><img src="https://oar.sh/assets/shots/agents-overview.png?v=0.9.45" alt="Background subagents running in parallel in the task panel, each with live token counts, elapsed time, and its own Stop button"></picture></a>
<br><sub>Agents working in parallel, each with live token counts and its own Stop.</sub>
</td>
</tr>
<tr>
<td valign="top">
<a href="https://oar.sh/assets/shots/question-card.png?v=0.9.45"><picture><source media="(prefers-color-scheme: light)" srcset="https://oar.sh/assets/shots/question-card.light.png?v=0.9.45"><img src="https://oar.sh/assets/shots/question-card.png?v=0.9.45" alt="A question card in the middle of a turn: the agent offers several choices and a free-text reply"></picture></a>
<br><sub>When the agent needs a decision, it asks, and waits for your answer.</sub>
</td>
</tr>
<tr>
<td valign="top">
<a href="https://oar.sh/assets/shots/thoughts.png?v=0.9.45"><picture><source media="(prefers-color-scheme: light)" srcset="https://oar.sh/assets/shots/thoughts.light.png?v=0.9.45"><img src="https://oar.sh/assets/shots/thoughts.png?v=0.9.45" alt="An expanded Thoughts block showing the agent's reasoning above its reply"></picture></a>
<br><sub>Read the reasoning, not just the answer.</sub>
</td>
</tr>
<tr>
<td valign="top">
<a href="https://oar.sh/assets/shots/watching-agents.png?v=0.9.45"><picture><source media="(prefers-color-scheme: light)" srcset="https://oar.sh/assets/shots/watching-agents.light.png?v=0.9.45"><img src="https://oar.sh/assets/shots/watching-agents.png?v=0.9.45" alt="A session watching two other sessions: a finished reply arrives as a compact relay-event row, the watching 2 sessions list is open with Unsubscribe, and a request to also watch a session on a paired relay waits on an Allow / Deny card"></picture></a>
<br><sub>Agents that watch agents: woken by events, approving nothing.</sub>
</td>
</tr>
</table>

<a id="quick-start"></a>
<a id="prerequisites"></a>
<a id="start-the-relay"></a>
<a id="the-oar-command"></a>

## Install

1. **Install.** Run `curl -fsSL oar.sh/install | sh` (macOS, Linux) or `irm oar.sh/install.ps1 | iex` (Windows PowerShell). On macOS and Linux the installer says what it is about to do and asks once, then installs OAR into your home directory, writes a config, makes a relay token (shown once, with a sign-in link: keep it in your password manager), starts the relay, and prints its address with a QR code. On Windows, run `oar start` afterwards.
2. **Open the address** it printed; `oar url` prints it again. On the relay's own machine that is `http://localhost:3333/`. For your phone, switch on LAN access with `oar setup --lan`, or use a [tunnel](#remote-access); then sign the phone in with **⚙️ Settings → Security → Sign in another device**, or `oar url --sign-in` on the relay host, a link and QR code that work once.
3. **Turn on an agent** under **⚙️ Settings → Providers**, then start a conversation with **+ New Chat** (**New** on a phone).

You need Node.js 22.13 or newer (the macOS and Linux installer brings its own when yours is missing or older) and an account with the agent you want to use; see [Prerequisites](docs/install.md#prerequisites). There are also installs [with npm](docs/install.md#npm) and [from a git checkout](docs/install.md#from-a-git-checkout).

`oar` alone opens a menu. `oar start`, `stop`, `restart` and `status` control the relay, `oar service install` starts it at boot or sign-in and keeps it running (a systemd user service on Linux, also for a git checkout; the sign-in autostart on Windows), `oar doctor` shows what it uses, and `oar update` installs a new release (as does **⚙️ Settings → General → Check for updates**). All the details are in [Installing and running OAR](docs/install.md): [the `oar` command](docs/install.md#the-oar-command), [where OAR keeps its files](docs/install.md#where-oar-keeps-its-files), and [updating](docs/install.md#updating).

<a id="providers"></a>
<a id="claude-cloud"></a>
<a id="claude-agent-sdk"></a>

## Runtimes

The runtime (the *provider* in the UI) is chosen in **New Chat** and stays fixed for that conversation: switching a provider off, or removing its key, moves no conversation to another one.

| Runtime | What it is | What you need |
| ------- | ---------- | ------------- |
| [**GitHub Copilot**](docs/providers.md#github-copilot) | GitHub's coding agent, with every model your Copilot plan offers; it can be switched off, and a new relay turns it on when the Copilot CLI is installed and has run once | The Copilot CLI 1.0.113 or later, signed in on the relay host |
| [**OpenAI (BYOK)**](docs/providers.md#openai-byok-and-openai-image) | Copilot's agent against OpenAI or a compatible endpoint | Your own API key |
| [**OpenAI Image**](docs/providers.md#openai-byok-and-openai-image) | A chat whose replies are images, with a daily spending cap; agents can use it too | The same key |
| [**OpenAI API**](docs/providers.md#openai-api) | OpenAI's Codex engine, installed and checked by OAR; Codex never sees your key (Linux x64 and Windows x64) | An OpenAI API key, saved and switched on in **⚙️ Settings › Providers › OpenAI API** |
| [**Claude**](docs/providers.md#claude-agent-sdk) | Claude Code on your machine | A Claude login, made from **⚙️ Settings** |
| [**Claude API**](docs/providers.md#claude-api) | Claude Code on your machine, billed to a Claude Console API key; a Claude chat can switch between the two | A Claude Console API key |
| [**Claude Cloud**](docs/providers.md#claude-cloud) (experimental) | Claude Code in a sandbox at Anthropic, on a GitHub repository | A claude.ai account with GitHub connected |
| [**Cursor**](docs/providers.md#cursor-agent-sdk) | Cursor's agent | A Cursor API key |
| [**Grok**](docs/providers.md#grok-cli-acp) | xAI's Grok CLI | A Grok sign-in, made from **⚙️ Settings** |
| [**DeepSeek**](docs/providers.md#deepseek) | Claude Code on your machine, thinking with DeepSeek's models | A DeepSeek API key |
| [**Antigravity (Google AI plan)**](docs/providers.md#antigravity-google-ai-plan) | Google's agy CLI on your own Plus, Pro or Ultra plan, with a usage card and a quota check on a click (Linux x64 and Windows x64) | agy installed by you on the relay host, signed in from **⚙️ Settings** |
| [**Gemini API**](docs/providers.md#gemini-api) | Claude Code on your machine, thinking with Google's Gemini models | A Gemini API key from Google AI Studio |

API keys are entered in **⚙️ Settings** and stay on the relay host. The Copilot, Claude and Grok CLIs can be [installed and updated from the browser](docs/providers.md#installing-a-provider-cli-from-the-relay), and Claude and Grok signed in to there too, so for them no shell on the host is needed; Copilot still wants one `copilot` login in a terminal. Each runtime discovers its own [models](docs/providers.md#models). The full picture of each runtime is in [Providers](docs/providers.md).

<a id="highlights"></a>
<a id="using-the-web-ui"></a>

## What you can do

<table>
<tr>
<td width="62%" valign="top">
<a href="https://oar.sh/assets/shots/steering.png?v=0.9.45"><picture><source media="(prefers-color-scheme: light)" srcset="https://oar.sh/assets/shots/steering.light.png?v=0.9.45"><img src="https://oar.sh/assets/shots/steering.png?v=0.9.45" alt="A running Claude turn with a message steered into it mid-turn, the reply streaming with its tool calls, and the Steer button in the composer"></picture></a>
<br><sub>Send a message while the agent works, and it steers the running turn.</sub>
</td>
<td width="38%" valign="top">
<a href="https://oar.sh/assets/shots/usage-copilot-compact.png?v=0.9.45"><picture><source media="(prefers-color-scheme: light)" srcset="https://oar.sh/assets/shots/usage-copilot-compact.light.png?v=0.9.45"><img src="https://oar.sh/assets/shots/usage-copilot-compact.png?v=0.9.45" alt="The GitHub Copilot card in Check Usage: AI credits used of the month's allowance, unlimited chat and completions, and what the last turn used"></picture></a>
<br><sub>What each plan has left, in one place.</sub>
</td>
</tr>
</table>

- **Watch a turn live**: the reply, the agent's thoughts and every tool call appear as they happen, and each sub-agent gets a bubble of its own. **Stop** is always one tap away ([While a turn runs](docs/web-ui.md#while-a-turn-runs)).
- **Steer or queue**: a message sent during a turn goes into it (Claude, Copilot) or waits behind it ([While a turn runs](docs/web-ui.md#while-a-turn-runs)).
- **Answer questions**: the agent asks on a card with one-click choices, checkmarks or free text, and waits for you; the **Inbox** gathers the open questions of this relay and the paired ones, by relay and session group, with filters and folds ([Question cards](docs/web-ui.md#question-cards), [the Inbox](docs/agents-together.md#the-inbox)).
- **Background work**: a task panel lists the commands and sub-agents that outlive a reply, each with its own **Stop** and its full record, and a chat's worker log opens from its menu; a command's console shows its output live, says when it has gone quiet and counts a test run's passes and failures; the panel and its consoles come back after a relay restart, and a queued restart shows what it waits for and asks after a maximum wait ([Background tasks](docs/web-ui.md#background-tasks), [After a relay restart](docs/web-ui.md#after-a-relay-restart), [worker log](docs/web-ui.md#files-git-and-previews)).
- **Choose how the agent works**: `ask`, `plan`, `agent` or `autopilot`, plus model and reasoning effort, per message, from the composer's **⚙** ([The composer](docs/web-ui.md#the-composer), [Relay modes](docs/web-ui.md#relay-modes)).
- **Files and git**: browse the workspace, preview files, review git changes in a diff viewer, and publish a dev server as a preview link ([Files, git, and previews](docs/web-ui.md#files-git-and-previews), [preview servers](docs/preview-servers.md)).
- **Media**: the pictures and videos of a session, or of every session, in one gallery, with a file viewer that moves through all of them ([Media](docs/web-ui.md#media)).
- **Usage and context**: plan limits and credits of every provider, the estimated spend of DeepSeek and Claude API keys and of OpenAI images, daily charts by model over the last 7, 30 or 90 days, and what fills the model's context window ([Usage and context](docs/web-ui.md#usage-and-context)).
- **Your conversations everywhere**: the history lives on the relay, drafts follow you from device to device, and conversations can be searched, archived (which cancels what was still queued for them), grouped and pinned, and **🔥** narrows the list to the sessions active in a window you choose ([The conversation list](docs/web-ui.md#the-conversation-list), [drafts](docs/web-ui.md#drafts-across-devices), [session groups](docs/web-ui.md#session-groups), [pins](docs/web-ui.md#pinned-messages)).
- **Share** a conversation as a read-only link, hide single messages and the host's paths from it, and see when it was opened ([Sharing](docs/web-ui.md#sharing)).
- **On your phone**: install OAR as an app and get push notifications, sent by the relay itself with nothing to set up; back walks through the conversations you opened, a pinch zooms the whole app, and held sideways it keeps a phone's layout ([Notifications and the app](docs/web-ui.md#notifications-and-the-app), [back and forward](docs/web-ui.md#back-and-forward), [zoom](docs/web-ui.md#zoom), [a phone held sideways](docs/web-ui.md#a-phone-held-sideways)).

The full tour is in [Using the web UI](docs/web-ui.md); every setting and config key is in [Settings and configuration](docs/configuration.md). What changed in each release is in the [changelog](CHANGELOG.md), with [0.9.45](CHANGELOG.md#0945--2026-12-19) as the latest.

## Remote access

Out of the box the relay answers only on its own machine. There are three ways to reach it from elsewhere:

- **Same network**: `oar setup --lan` opens the relay to your LAN and prints a QR code for your phone.
- **Cloudflare Tunnel**: no server of your own and no open port. You need a Cloudflare account and `cloudflared` on the relay host ([how](docs/remote-access.md#optional-remote-internet-access-cloudflare-tunnel)).
- **SSH tunnel**: through a server you already run, behind your own HTTPS proxy ([how](docs/remote-access.md#optional-remote-internet-access-ssh-tunnel)).

```mermaid
flowchart LR
  phone["📱 Phone"]
  subgraph host["Your computer"]
    relay["OAR relay"]
    cfd["cloudflared"]
  end
  cf["Cloudflare"]
  vps["Your server<br/>HTTPS proxy"]
  phone -- "same network<br/>oar setup --lan" --> relay
  phone -- HTTPS --> cf --> cfd --> relay
  phone -- HTTPS --> vps -- "SSH tunnel" --> relay
```

The relay keeps both tunnels running and reconnects them by itself. Beyond your own network, always go through HTTPS. Behind a reverse proxy of your own on another host, tell the relay to trust it ([how](docs/remote-access.md#behind-a-reverse-proxy)). The details are in [Remote access](docs/remote-access.md).

<a id="remote-relays"></a>
<a id="agent-sessions"></a>
<a id="watching-sessions"></a>

## Agents working together

- **Paired relays**: connect the OAR on your workstation with the OAR on a server. An agent on one can then read, prompt and start sessions on the other, once you mention that relay with `@`.
- **Agent sessions**: an agent hands parts of its task to new sessions on its own relay, waits for them and reads their results. It is off until you switch it on, the first session asks for your approval, and at most 4 run at once.
- **Watching sessions**: an agent subscribes to other sessions and is woken when a question waits, an error happens, or a reply arrives, instead of polling; if it asks, also when the relay runs again after a restart.
- **Late replies**: a reply to a prompt the agent stopped waiting for still reaches its conversation, as a relay event, when the other session's turn ends.

```mermaid
flowchart LR
  you(("You")) --> A
  subgraph r1["Relay on your workstation"]
    A["Your agent's session"] -- "starts, waits for" --> B["A session it started"]
  end
  subgraph r2["Paired relay on a server"]
    C["A session there"]
  end
  A -- "reads, prompts, waits" --> C
  C -. "question, reply, error" .-> A
```

You stay in charge: per paired relay you decide whether agents may only read, also prompt, or do everything, and in the `ask` and `plan` modes every write asks you first. A subscription only notifies; it approves nothing. The loop guard asks you once an agent has sent 30 prompts to other agents without a message from you; **Settings → Relays → Agent sessions → Loop guard** changes the number, and a card's **Allow for this session** stops asking for that session until you revoke it.

<p><a href="https://oar.sh/assets/shots/cross-relay.png?v=0.9.45"><picture><source media="(prefers-color-scheme: light)" srcset="https://oar.sh/assets/shots/cross-relay.light.png?v=0.9.45"><img src="https://oar.sh/assets/shots/cross-relay.png?v=0.9.45" alt="A session watching two sessions on a paired relay: a reply arrives as a relay-event row, and after a short outage the events the other relay kept arrive as one replayed row" width="720"></picture></a></p>

How pairing, permissions and limits work is in [Agents working together](docs/agents-together.md).

## Security notes

- **The relay token is the key to everything.** Whoever holds it, or a URL carrying `?token=`, can have your agents run commands on the host. Keep it in your password manager: the relay stores only its hash and shows a new one once. `oar setup --new-token` replaces it. Agents get tokens of their own (`OAR_AGENT_TOKEN`) that cannot answer your question cards, change settings or pairings; browsers hold a session of their own with a proof key, and paired relays sign in with keys of their own (see [Security notes](docs/security.md)).
- **Sensitive files ask you.** A Claude session's edit to a file such as `.bashrc` or one under `.git/` waits for your **Allow once** on a Safety check card, in every mode.
- **OAR adds reach, not a sandbox.** Agents act with the permissions of the user the relay runs as.
- **Local by default.** The relay answers only on its own machine until you change that. Beyond your network, use one of the [tunnels](#remote-access).
- **Public links are public.** Anyone with a shared-conversation or preview link can open it without signing in.
- **No telemetry.** The only request to oar.sh is the update check, and it is off until you turn it on.

How keys, cookies, served files, paired relays and Claude Cloud's use of the Claude login are handled: [Security notes](docs/security.md).

## Troubleshooting

| Symptom | What to do |
| ------- | ---------- |
| A runtime is missing from **New Chat** | Turn it on in **⚙️ Settings → Providers**. A new relay starts with Copilot on only when the Copilot CLI is installed and has run once, and every other runtime off |
| A reply says a CLI is missing or signed out | Press the button on the failed reply (**Install Grok CLI**, **Sign in to Grok**, **Claude settings**) |
| Banner says *CLI is offline* | Normal on an idle relay: send a message, and the banner clears once the conversation's worker connects |
| A conversation seems wedged | A Claude turn that has been silent for 10 minutes (30 while a tool runs) ends by itself and the next message starts Claude Code again. Otherwise **☠️ Kill session** in the **︙** menu, then retry or send a new message |
| `npm install -g @oar-sh/oar` fails with `EACCES` | Do not use `sudo`; run the installer, which installs into your home directory |

`oar doctor` prints the version, paths, port and provider CLIs in use. More symptoms are in [Troubleshooting](docs/troubleshooting.md).

<a id="settings-and-configuration-reference"></a>
<a id="repository-layout"></a>

## Documentation

| Guide | What is in it |
| ----- | ------------- |
| [Installing and running OAR](docs/install.md) | Prerequisites, every install method, starting the relay, the `oar` command, files, updating |
| [Providers](docs/providers.md) | Each runtime in detail, installing provider CLIs from the relay, models |
| [Using the web UI](docs/web-ui.md) | Conversations, the composer, running turns, question cards, background tasks, files, usage, sharing, zoom and navigation, the menu |
| [Settings and configuration](docs/configuration.md) | Settings, `config.json`, environment variables, stuck-turn detection |
| [Remote access](docs/remote-access.md) | SSH and Cloudflare tunnels, a reverse proxy on another host, the session-worker path guard |
| [Agents working together](docs/agents-together.md) | Paired relays, agent sessions, watching sessions |
| [MCP servers](docs/mcp-servers.md) | HTTP, legacy SSE and local (stdio) servers, npm packages, testing and accepting a server's tools |
| [Browser link](docs/browser-link.md) | Linking your Chrome to the relay, sharing tabs with agents, the `browser` action, across relays |
| [Pipelines](docs/pipelines.md) | The pipeline file, ports and types, segment types, executors, triggers, failures, the GPU queue, limits, rights, secrets, two worked examples |
| [Security notes](docs/security.md) · [Troubleshooting](docs/troubleshooting.md) | The full lists |
| [Preview servers](docs/preview-servers.md) · [Copilot CLI with your own key](docs/copilot-cli-byok.md) · [Planned host maintenance](docs/host-maintenance.md) | Publishing dev servers; BYOK notes; a pipeline that reboots the host when the relay is idle |
| [DEVELOPING.md](DEVELOPING.md) · [server/README.md](server/README.md#api-reference) · [CHANGELOG.md](CHANGELOG.md) | Development, tests, relay internals and the repository layout; the HTTP API; release notes |

The most complete guide, in six languages, is [oar.sh/docs](https://oar.sh/docs/).

## Authors

[materia79](https://github.com/materia79) · [d2x](https://github.com/d2x)
