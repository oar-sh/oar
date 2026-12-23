# Providers

The runtimes OAR drives, what each needs, and what each conversation can do with it. This is the detail behind the [README](../README.md#runtimes); the most complete guide is [Providers on oar.sh](https://oar.sh/docs/providers/overview/).

The runtime (called the *provider* in the UI) is chosen in **New Chat** and then fixed for that conversation, also before its first message: the composer offers only that provider's models, its label starts with **🔒**, and the note under **Model** in its **⚙** settings states this — `🔒 Session locked to GitHub Copilot / OpenAI / OpenAI Image / Claude SDK / ☁ Claude Cloud / Cursor SDK / Grok / DeepSeek models.`, colour-coded per provider; a Claude API chat reads `🔒 Session locked to Claude API models.` For another provider, start a new chat. The one change a chat can make is a Claude chat's billing, between your subscription and the Claude API key (see [Claude API](#claude-api)). OpenAI and Grok sessions also pin one exact model once the first message is sent, which the note names in parentheses and the **Model** field shows as a disabled `🔒` entry.

No conversation moves to another provider when a provider is switched off or loses its key: switching a provider off takes it out of **New Chat**, and a conversation that has no message yet keeps its provider. Its first message then goes as in a started chat of that provider: a Copilot chat refuses it while Copilot is off, a Claude API chat fails it with its note, and the others fail at the worker once their key is gone. Removing the OpenAI, Cursor, DeepSeek or Claude API key is refused as long as any conversation of that provider, archived ones and OpenAI Image chats included, has a message or a queued one; switch the provider off instead.

| Runtime | Enable via | Auth | Notes |
| ------- | ---------- | ---- | ----- |
| **Copilot** | ⚙️ Settings → Providers → Copilot → **Enable GitHub Copilot**; the tab also installs the CLI. Log in once with `copilot` in a terminal on the relay host | the relay host's Copilot CLI login | A headless Node worker per conversation, on the SDK that comes with the Copilot CLI. The only runtime that reports Copilot usage |
| **OpenAI (BYOK)** | ⚙️ Settings → Providers → OpenAI | your API key, stored in the relay database | Runs the Copilot runtime against an OpenAI-compatible endpoint; needs the Copilot CLI installed on the relay host |
| **OpenAI Image (BYOK)** | ⚙️ Settings → Providers → OpenAI | the same key | The relay calls the OpenAI Images API itself; a chat whose replies are images |
| **Claude (Agent SDK)** | ⚙️ Settings → Providers → Claude | the relay host's Claude login, **switchable from the panel** | A dedicated Node worker per conversation. The Claude Code CLI can be installed and updated from the panel |
| **Claude API** | ⚙️ Settings → Providers → Claude API | your Claude Console API key, stored in the relay database | The Claude worker on the key instead of the host's Claude login; billed to the Console organisation the key belongs to. A Claude chat can switch between the two |
| **Claude Cloud** | ⚙️ Settings → Providers → Claude Cloud (off by default) | the relay host's Claude login (a claude.ai account), read from the Claude CLI | Claude Code in a sandbox at Anthropic, on a clone of a GitHub repository. Results come back as pushed branches; billed to that Claude account. Uses API endpoints that are not a documented public API (see [Claude Cloud](#claude-cloud)) |
| **Cursor (Agent SDK)** | ⚙️ Settings → Providers → Cursor | your Cursor API key, stored in the relay database | A dedicated Node worker per conversation through the Cursor Agent SDK |
| **Grok (CLI ACP)** | ⚙️ Settings → Providers → Grok | the relay host's Grok CLI login, **sign in and out from the panel** | Drives the Grok CLI's `grok agent stdio` over ACP. The CLI can be installed and updated from the panel |
| **DeepSeek** | ⚙️ Settings → Providers → DeepSeek | your DeepSeek API key, stored in the relay database | Runs Claude Code (bundled with the Agent SDK) on the relay host against DeepSeek's Anthropic-compatible API; billed to the DeepSeek account |

## What the agent SDKs contact

OAR itself sends nothing anywhere but the update check, which is off until you enable it (see [Security notes](security.md)). The three agent SDKs it runs, and the CLIs that come with them, talk to their own services from the relay host whenever a chat of theirs runs:

- **Copilot** (the Copilot CLI and the SDK that comes with it): GitHub's Copilot service, on the host's Copilot CLI login. OpenAI (BYOK) chats run the same runtime against the OpenAI-compatible endpoint you configured.
- **Claude, Claude API and DeepSeek** (`@anthropic-ai/claude-agent-sdk`, which brings Claude Code): Anthropic's API, on the host's Claude login or on the Claude API key; DeepSeek chats on DeepSeek's endpoint instead. In Claude and Claude API chats Claude Code also makes its own calls to Anthropic (update checks, telemetry, error reports) as it does anywhere; a DeepSeek chat switches those off (see [DeepSeek](#deepseek)).
- **Cursor** (`@cursor/sdk`): Cursor's backend (`api2.cursor.sh`), on your Cursor API key; the agent runs there, and its tools run on the relay host through the SDK. The SDK carries Statsig's JavaScript client, a dependency it pins, to read feature flags; in the version OAR ships, that client starts with its event logging off and its own network traffic blocked, and takes its flags from Cursor's backend. Package scanners still list it as telemetry. There is no setting to leave it out short of not using Cursor: the relay downloads the SDK only once Cursor is set up or used.

None of them comes in OAR's package. The Copilot CLI is yours to install, and the relay downloads the Claude and Cursor SDKs from npm only for a provider you set up or use (see [Agent SDKs](install.md#agent-sdks)).

## GitHub Copilot

*On oar.sh: [GitHub Copilot](https://oar.sh/docs/providers/github-copilot/)*

Copilot conversations, and OpenAI (BYOK) and OpenAI Image ones, run in a headless Node worker per conversation that drives the SDK of the relay host's Copilot CLI. The worker has [mid-turn steering](web-ui.md#while-a-turn-runs), the [background task panel](web-ui.md#background-tasks) with a working **Stop**, **Cancel** on a steered message the runtime has not picked up yet, and multi-select question cards, for every Copilot model, hosted or BYOK. There is no terminal (TUI) view of a Copilot session and no built-in Copilot CLI slash commands.

The relay downloads nothing for Copilot: the SDK is the `copilot-sdk` folder inside the Copilot CLI's version folder, so it is there once the [GitHub Copilot CLI](https://github.com/github/copilot-cli) is installed and has run once (`copilot --version`). OAR needs Copilot CLI **1.0.113 or later**; with an older one the turn fails with *"The installed Copilot SDK … is older than 1.0.113, which this OAR needs. Update the Copilot CLI …"*, and model discovery and the session import stop with the same message. **⚙️ Settings → Providers → Copilot** can install and update the CLI and does that first run itself (see [Installing a provider CLI from the relay](#installing-a-provider-cli-from-the-relay)); you still log in once in a terminal on the relay host by running `copilot`. The relay looks for it each time a Copilot, OpenAI (BYOK) or OpenAI Image conversation's worker starts, so a CLI installed or updated while the relay runs is found without a restart. It takes the newest version in the Copilot CLI's package folders (`~/.cache/copilot/pkg` on Linux, `~/Library/Caches/copilot/pkg` on macOS, `%LOCALAPPDATA%\copilot\pkg` on Windows, and `~/.copilot/pkg`; `COPILOT_PKG_DIR` adds a location), unless `COPILOT_SDK_PATH` names the runtime's `copilot-sdk` directory directly. When it finds none, the worker does not start and the turn fails with *"Copilot SDK not found. Install the GitHub Copilot CLI and run it once (copilot --version); no relay restart is needed. Looked in: …"*, naming the folders it searched.

**Enable GitHub Copilot** on **⚙️ Settings → Providers → Copilot** switches the provider on and off like the others' switches. A relay that was in use before the switch existed keeps Copilot on. On a new relay the first start decides it once: on when the Copilot CLI is installed and has run once (its version folder is unpacked in the CLI's package cache; `COPILOT_SDK_PATH` does not count), off otherwise; installing the CLI later does not switch it on, and the CLI row then says *Switch Copilot on above to use it*. If the database update that keeps Copilot on for a relay in use fails at a start, Copilot stays off until a later start applies it or you switch it on, and the relay's log says so; nothing is decided from the CLI meanwhile. Switching it on runs a Copilot model discovery. While it is off:

- Copilot is not in **New Chat**, its models leave the model lists and **🤗 Select Models**, and **Check Usage** has no Copilot card.
- The relay starts no Copilot session import and no model discovery, at start or on a CLI install.
- A create that names Copilot or one of its models is refused with `COPILOT_NOT_ENABLED`, one that names no provider with `PROVIDER_REQUIRED`, and with no chat open the composer points to **+ New Chat** (**+ New** or **New** in a narrow list, **New** on a phone). Paired relays on 0.9.30 or later see Copilot as not set up; one still on 0.9.29 lists it as set up, but a session it starts there is refused and nothing is created.
- A Copilot chat keeps its history but takes no message: a send through `POST /api/message` (the composer, an agent's `send`) is refused with `409 COPILOT_SWITCHED_OFF` and the composer points to **Copilot settings**; a message queued another way (a schedule, a relay event, a plan card's action, a resumed turn) or already queued is queued and fails with the switch's note and a **Copilot settings** button. No Copilot worker starts for it, also not on an unarchive, a manual launch or a message that was taken just before the switch went off (`COPILOT_SWITCHED_OFF`); a Copilot worker on older code that the relay replaces after an update is stopped and not started again. Switch Copilot on again to continue; a refused message is sent again by hand.
- Deleting a Copilot chat does not start Copilot: the chat goes, and its session stays in the Copilot CLI's session folder. Reloading a Copilot chat's history from Copilot (`POST /api/conversation/:id/refresh-history`) is refused with `409 COPILOT_SWITCHED_OFF`.
- Compacting a Copilot chat with `/compact` is refused with `409 COPILOT_SWITCHED_OFF` and the reason; nothing is created or archived. A compacted chat keeps its chat's provider, model and effort, so compacting a chat on another provider is not affected by the Copilot switch.

OpenAI (BYOK) and OpenAI Image keep their own switch: they need the Copilot CLI, not Copilot's switch or its login, and the OpenAI tab says *Needs the GitHub Copilot CLI* with an **Install** button while the CLI is missing.

Copilot turns report their own per-turn billing to the relay, which appears as the **Last SDK worker turn** section on the Copilot card in **Check Usage**. The card's meters come from the account-level quota API.

## OpenAI (BYOK) and OpenAI Image

*On oar.sh: [OpenAI](https://oar.sh/docs/providers/openai/)*

Save your key in **⚙️ Settings → Providers → OpenAI**, together with an optional **Base URL** (default `https://api.openai.com/v1`). **Enable OpenAI API key for New Chat model selection** is on once a key is saved, and saving discovers the endpoint's models from `/v1/models`. The status under the key says whether the key works: *saved, not tested yet* until a call is made with it, then the result of the last real call (the model list, an image turn or a pipeline's audio step), with OpenAI's error when it failed (never any part of the key). A new key or base URL is untested again.

- **OpenAI (BYOK)** conversations run the Copilot runtime against that endpoint with your key. They need the Copilot CLI installed on the relay host (see [GitHub Copilot](#github-copilot)), not signed in.
- **OpenAI Image (BYOK)** conversations are chats whose replies are images. **New Chat** asks for **Quality** and **Size** instead of reasoning effort, and **Edit this image** under a generated image iterates on it. The relay calls the OpenAI Images API itself (`/images/generations`, or `/images/edits` with the attached or generated images, all of them in order, the first as the base); these turns never go to the Copilot runtime, but an image conversation's worker is the Copilot one, so the Copilot CLI must be installed on the relay host here too. **New Chat** offers the image models of the key's list and preselects the one you last started an image chat on, else the first listed. A new chat always names its model: one asked for without a model is refused with the models on offer (`MODEL_REQUIRED`).

In an image chat the composer's **⚙** settings have **Image size** (the model's sizes, and **Custom…** for any W×H a gpt-image model takes, checked as you type: an invalid size keeps the message as a draft), **Quality**, **Count** (1 to 4; not on dall-e-3), and for gpt-image models **Format** (PNG, WebP, JPEG) and **Background** (Auto, Transparent, Opaque; Transparent not with JPEG). This browser keeps the size, count, format, background and preset per chat; the quality is saved with the chat. While the image is made the reply's bubble shows a placeholder with a running timer, the size and the quality, then the partial previews gpt-image models stream (two per image), then the final image. A second try after a failed first one starts the placeholder over. Previews are for your open clients only: they are no part of the transcript, of shared views, of the media gallery or of what agents read, and their files are deleted when the turn ends, well or not. dall-e models send no previews.

What an image turn takes, per model family (agents set it through `relay_tool`, see [Agents working together](agents-together.md#images-in-prompts-and-replies)):

| | gpt-image-* | dall-e-3 | dall-e-2 |
|---|---|---|---|
| Size | `auto`, or any W×H with both edges multiples of 16, the longer edge at most 3840, at most 3840×2160 pixels, aspect between 1:3 and 3:1; gpt-image-2 and the later 2.x models at least 655,360 pixels (1024×640) | 1024×1024, 1792×1024, 1024×1792 | 256×256, 512×512, 1024×1024 |
| Quality | auto, low, medium, high; xhigh and max on the gpt-image-2.5 and 2.6 models | standard, hd | standard |
| Images per turn | 1 to 4 | 1 | 1 to 4 |
| Format, background | png, webp or jpeg; auto, transparent (png or webp) or opaque | — | — |

On a dall-e model, `auto` as the size or the quality sends none, so OpenAI's own default applies.

A reply with no text of its own reads like `1 image · 1536x1024 · gpt-image-2`, so the transcript and agents get the same line.

When OpenAI does not answer in time (3 minutes for a new image, 5 for an edit, the whole stream of previews included; `openaiImageGenerateTimeoutMs` and `openaiImageEditTimeoutMs` in [config.json](configuration.md)), answers with a server error, or the connection or the stream of previews breaks, the relay tries once more and then ends the turn with a note that says whether the request may have been billed (`OpenAI did not answer within 180 s (tried twice); the request may have been billed; retry the message.`). A refusal from OpenAI (a 4xx, a rate limit or an exhausted quota included) is not retried; the note carries OpenAI's message. The one exception is a 400 that names the stream fields (an OpenAI-compatible endpoint that streams no images): the request goes once more without them, and that resend is the second of the two requests, so if it fails the turn ends there. A stream that breaks off or runs out of time after every image it was asked for arrived keeps those images and is not sent again. When the second try succeeds after one that may have reached OpenAI (a timeout, a server error, a broken connection), the reply says so after its line: `Note: OpenAI did not answer the first try within 180 s; it was sent once more and the first try may have been billed as well.` A first try that never left the relay (OpenAI could not be reached) adds no note. An image turn whose request went out is never put back into the queue, and a relay restart during the call ends it with the same "may have been billed" note, so one message costs at most two requests to OpenAI.

**What image turns cost, and the daily cap.** The relay prices every try of an image turn as it ends, from the usage OpenAI reports and OpenAI's published rates for that model (the table in `shared/openai-image-prices.mjs`, each entry with its source and date). Where OpenAI reports no usage for a try that may have been billed (a timeout, a server error, a broken connection or stream, a reply the relay could not read), the relay books an estimate from the model, size and quality instead: the image's output, 100 output tokens for each partial preview that arrived (0 to 2 per image), and an allowance for the input that is an assumption, as OpenAI publishes no input counts (500 text tokens for the prompt, 4,000 image tokens per attached image). The amount a request holds against the cap while it runs is the same estimate without partials. A model the table does not know is booked at the dearest price the table lists for that size and quality, across all its models, and marked "(price unknown, estimated)". A turn of several images whose stream broke off after some of them books only the usage OpenAI reported for those. The reply line ends with the turn's cost (`1 image · 1536x1024 · gpt-image-2.5-flare · ~USD 0.04`, "(estimate)" where a part is one), the conversation's ︙ menu shows what its images cost, and **Check Usage** has an **OpenAI images** card with today, this month and the cap (see [Usage and context](web-ui.md#usage-and-context)).

The relay stops image turns at a daily cap, **USD 5** unless you change it in **Daily image cap (USD)** under **⚙️ Settings → Providers → OpenAI** and press **Save cap** (0 means no cap, else 0.01 to 10,000, two decimals); the line under it shows today's spend, this month's and what is in flight. The day is the relay's local day. Before each request goes out, the relay adds that request's estimate to what today already cost, the estimates and unknown-price stand-ins included (on purpose, unlike the Claude API cap, which counts priced spend only), and to the requests still running; above the cap the request is not sent and the turn ends with a note (`OPENAI_IMAGE_DAILY_CAP_REACHED`). From 80 % on, the reply line ends with today's figure (`· today USD 4.10 of 5.00 (82 %)`) and image chats show it above the composer; once the cap is reached that line turns red and says so. Once the cap is reached, a new message to an image model is refused before it is queued, for you and for agents alike; a running turn finishes, and other models are never affected. **Allow past the cap for today** in the same place (**Allow for today** once the cap is reached) lifts the cap until midnight relay time, and **Stop allowing** sets it back; only you can set them there, a paired relay cannot.

**Presets.** An image chat's composer has a **Preset** select with five built-ins (Draft square 1024x1024 low; Photo landscape 1536x1024 medium; Portrait 1024x1536 medium; Wallpaper 4K 3840x2160 high; Sticker 1024x1024 medium, PNG, transparent background) and your own, saved with **Save as preset…** and deleted under **⚙️ Settings → Providers → OpenAI** (at most 30, names of up to 40 characters, never a built-in's name). Picking one fills the fields so you see its values; a value the chat's model does not take is skipped, its field keeps what it shows, and the note under the select names it (`Not for dall-e-3: …`). **Save as preset…** asks for a name and keeps what the fields show; a name you already use asks before it replaces that preset. A preset sits between the chat's image defaults and the fields you set yourself: what you choose after picking it wins. A message keeps the options it was queued with, so changing a preset does not change messages already waiting. Agents name a preset as `image.preset` (see [Agents working together](agents-together.md#images-in-prompts-and-replies)).

Copilot lists `gpt-image-*` and `dall-e-*` ids that its runtime cannot serve: they are left out of Copilot's model list, and a Copilot chat on one, or a switch to one, is refused with `IMAGE_MODEL_NEEDS_OPENAI` and a pointer to an OpenAI Image chat.

Turns on your own key are counted in **Check Usage** on the Copilot tab, as **Tokens — own OpenAI key**, apart from the Copilot plan's figures and without a cost. OpenAI reports no cache writes, so that column reads "—".

## Claude (Agent SDK)

*On oar.sh: [Claude](https://oar.sh/docs/providers/claude/)*

Turn on **⚙️ Settings → Providers → Claude → Enable Claude for New Chat model selection**. The relay authenticates through the Claude credentials on the host machine (`~/.claude`), so there is no key to enter.

Claude turns run on the Claude Code build bundled with the Agent SDK, so they need no Claude Code CLI on the host. Once the CLI is installed or updated from the panel (see [below](#installing-a-provider-cli-from-the-relay)) and the relay has restarted, turns run on that CLI instead; `CLAUDE_CODE_EXECUTABLE` in the relay's environment names one too. The CLI itself is needed for the account row, **Relogin** and **Logout**, and for Claude Cloud's login.

The Agent SDK, and the Claude Code build with it, is not part of OAR's package: the relay downloads it from npm after a Claude login, when you switch Claude on, or at the first Claude chat if it is still missing, and keeps it in the state root (about 360–370 MB; see [Agent SDKs](install.md#agent-sdks)). Claude API and DeepSeek chats use the same download. The **Claude Agent SDK** row in this tab shows its state and the pinned and installed version, with the install log and **Retry** or **Reinstall**.

**Commit attribution.** Commits an agent makes in a Claude session end with `Co-authored-by: Open Agent Relay (<model>) <no-reply@oar.sh>` — the model's name in the parentheses, e.g. `Claude Fable 5.1` — and pull request bodies with `🤖 Generated with [Open Agent Relay](https://oar.sh)`. The same tab has the choice: **OAR** (default), **vanilla** (Claude Code's own `Co-Authored-By: Claude …` lines) or **off** (no attribution). A repo folder can override it for all of its Claude sessions from the **🧠** context modal. A change reaches a running session with its next message (a switch back to vanilla restarts the session's CLI between turns). [Claude Cloud](#claude-cloud) chats follow the same setting. Other providers are not affected: their tools have no such setting.

**Background command limit.** **Claude background command limit** in the same tab (30 min to 8 h in 30-minute steps, default 2 h, saved with **Save Claude settings**) sets how long a command Claude runs in the background may take before Claude Code stops it, when Claude does not give the command a timeout of its own. Claude can still ask for up to 8 h for a single command. A command Claude runs in the foreground moves to the background after 2 minutes, so the turn goes on while it runs; commands that start with `sleep`, and commands of sub-agents, stay in the foreground and may then take up to the limit. Claude is also told the limit, to write the full output of long commands to a log file instead of piping it into `tail` or `head`, and to start runs that must survive a session restart detached with `nohup`. The CLI reads the limit when it starts: a change applies to Claude sessions started after you save, and a running session keeps its limit until it restarts. Claude Cloud chats are not affected.

The same panel manages the account itself. The row at the top names the signed-in account and plan, and:

- **Relogin** runs the Claude CLI's login on the relay host and brings the flow to the browser: the authorize link appears inline with a **Copy link** button — open it on any device, authorize on claude.ai, then paste the returned code back into the field. The relay holds no Claude secret; the CLI rewrites the host credentials, and a fresh model discovery runs straight after, so switching accounts needs no relay restart. The flow is pushed over the socket, so you can start it on one device and finish it on another, and closing the modal does not lose it.
- **Logout** asks for confirmation first and tells you how many Claude workers are running. Running Claude sessions keep the previous account's token until their worker exits; new sessions use the new account.

If Claude has never been logged in on the host, running `claude` there once works too.

Enabling Claude also runs model discovery against the Agent SDK and adds the discovered `claude-*` model IDs to the pickers. Use **🤗 Select Models → Claude SDK** to choose which of them appear in the composer. Discovery runs the Claude Code build bundled with the Agent SDK, so `claude update` alone never surfaces a new Claude model: that arrives with an OAR update, whose relay downloads the new Agent SDK when it starts.

What Claude conversations support:

- Per-message model and reasoning effort (`none`, `low`, `medium`, `high`, `xhigh`, `max`), changeable between turns, plus **Ultracode** on models that support `xhigh` — `xhigh` effort *and* multi-agent workflow orchestration, at a matching jump in token use
- All four relay modes — `plan` maps to the SDK's plan permission mode and produces a **Plan ready** board when the agent hands its plan over (see [the plan card](web-ui.md#relay-modes)), `ask` and `autopilot` adjust the system prompt
- Image and file attachments (images up to 5 MB are inlined; larger files are passed as paths for Claude to read)
- Question cards (including multi-select), thinking/thought streams, live reply streaming, and nested subagent bubbles
- **Mid-turn steering** with **Steer** / **Queue**, **Stop** on the reply bubble, and **Resend** for steered messages a Stop cut off (see [While a turn runs](web-ui.md#while-a-turn-runs))
- Background tasks that outlive the reply that started them, in the composer's task panel, including **Ultracode** workflow trees (see [Background tasks](web-ui.md#background-tasks))
- Session continuity across worker restarts — the native Agent SDK session id is stored and resumed
- Real context-window metrics, reported after each turn, and a per-conversation auto-compact window (see [Usage and context](web-ui.md#usage-and-context))

Differences from Copilot conversations:

- Cancelling one individual subagent works only for backgrounded ones; a subagent running inside the current turn can be stopped only by stopping the whole turn
- Claude turns are not included in the Copilot usage line, and no usage line is attached to their replies (Claude's own plan limits appear in **Check Usage**)
- The browsable **Session** root points at the Agent SDK's project directory rather than a Copilot session-state folder

## Claude API

Claude chats on a Claude Console API key instead of your subscription. Paste the key in **⚙️ Settings → Providers → Claude API** and turn on **Enable Claude API for New Chat and the billing switch**. The key comes from the Console's [API keys](https://platform.claude.com/settings/keys) page. Any `sk-ant-` Console key is taken; Claude login and session tokens (`sk-ant-oat…`, `sk-ant-ort…`, `sk-ant-si…`, `sk-ant-cc…`) and Admin keys (`sk-ant-admin…`) are refused when you save. A key Anthropic itself refuses stays saved, and the tab's status line says so (`API key saved, but Anthropic refused it: …`) until a save or **Refresh models** goes through. Create the key inside a workspace: Anthropic answers a key that is not tied to one with HTTP 400 (naming the workspace in OAR is planned).

The turns are billed to the Console organisation the key belongs to. A Claude API chat runs on the same Claude worker as a Claude chat, with the same tools, modes, question cards, sub-agents, steering, background tasks and `[1m]` long-context variants. Sub-agents, compaction, web search and Ultracode workflows run on the key too. That worker runs on the Claude Agent SDK, which the relay downloads when you save the key or switch Claude API on, unless a Claude or DeepSeek setup already did (see [Agent SDKs](install.md#agent-sdks)); the tab has the same **Claude Agent SDK** row as the Claude tab.

**Models.** Saving the key asks Anthropic which models it may use (`GET /v1/models`), and so do switching Claude API on again and **Refresh models**. Until the first answer the tab offers the Claude tab's models; when a later call fails, the stored list stays. **🤗 Select Models → Claude API** chooses which of them appear in the composer.

**Shared with the Claude tab.** Commit attribution, the background command limit, the effort levels (Ultracode included) and the compaction window are the Claude tab's, so a switch changes only who pays. The Claude API tab holds the key, the switch, the model list and the monthly cap.

**One `~/.claude`.** Claude API chats use the same Claude Code folder as subscription chats (`~/.claude`, or `CLAUDE_CONFIG_DIR`): the same global skills, plugins, MCP servers and transcripts. That is what lets a chat keep its session when it switches. What keeps the two billings apart:

- The worker of a Claude API chat starts Claude Code without any `ANTHROPIC_*` variable, Claude login token or provider switch of the relay's, then gives it the saved key. Settings on Claude Code's command line pin the address to `https://api.anthropic.com` and blank `ANTHROPIC_AUTH_TOKEN` and `apiKeyHelper`, above your user and folder settings. Hooks and the status line are off (see [DeepSeek](#deepseek) for what that covers).
- **Fail closed, both ways.** When Claude Code starts, it says where its credential came from. A Claude API turn whose credential is anything but the saved key stops there, with a note (`relay.claude-api-key-source`). A subscription turn that comes up on an API key (`env.ANTHROPIC_API_KEY` in `~/.claude/settings.json` or the folder's `.claude/settings*.json`, an `apiKeyHelper`, a Console login) stops too, with a note naming the source and the setting to remove. Claude Code sends its first model request a moment after that start, so at most one model request can go out on the wrong credential before the stop.
- `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` in the relay's own environment reach no chat (see [Environment variables](configuration.md#environment-variables)). Only the key saved in Settings is used, and only by Claude API chats.

**Switching a chat's billing.** A Claude chat, on either billing, has a **Billing** field with a `Subscription | API key` toggle in the composer's **⚙** settings while Claude API is on with a saved key (a chat on the key keeps it after Claude API is switched off, so it can move back). A **Subscription** or **API key** pill beside the composer's label shows the side the chat is on and opens the settings at that field. New Chat offers **Claude API** as a provider of its own too.

- The switch applies from the next turn: a running turn finishes on the billing it started on, and messages already queued run on the new one. The chat keeps its Claude Code session.
- The relay restarts the chat's Claude Code between turns. It waits for the running turn, an open question, a compaction or background tasks, and the toggle says which (`Moves to the API key after the running turn.`).
- The transcript notes each switch. The first turn on the key has no prompt cache and costs more.
- The switch is refused, with the reason on the toggle, when Claude API has no key or is off, when this month's cap is reached, when the Claude provider (the subscription) is switched off for a move back to it, or when the chat's model is not on the other side's list.
- A message sent from a page that still shows the old billing is not sent on the new one: it goes back into the draft. Nothing else switches a chat; only the toggle, the usage-limit banner's button and an agent's `send` (see [Agent sessions](agents-together.md#agent-sessions)).
- When a subscription chat is paused at the Claude usage limit, the banner offers **Switch this chat to API key** if the chat may move. The paused turn then carries on on the key at once. Nothing switches by itself.

**When Claude API cannot run a turn.** A turn on the key does not start while Claude API has no key, is switched off, or has reached its monthly cap, or while the relay cannot check those. The turn ends with a note and **Claude API settings** and **Switch to subscription**. A turn Anthropic refuses ends with a note and a button that fits: **Claude API settings** for a key it does not accept, **Add funds** when the credit is used up, **Console billing** for a billing error, **Console limits** for a spend limit or a rate limit that outlasted Claude Code's own retries. There is no usage-limit pause on the key.

**Monthly cap.** An optional cap in US dollars on the tab. Once this month's estimated spend (the relay's calendar month, in its time zone) reaches it, new turns on the key, switches to the key and new Claude API chats are refused, until the 1st or until you raise it. A running turn finishes. A turn's cost is booked when it ends, so turns already running can take the month past the cap. The cap counts only the priced part of the estimate, and while a cap is set, a spend that cannot be read counts as reached. Spend limits set in the Console apply on top.

**Spend.** The **Claude API** card in **Check Usage** shows what this relay's turns on the key are estimated to have cost today and this month, by model, and their tokens with cache writes and cache reads apart (see [Usage and context](web-ui.md#usage-and-context)). The figures are Claude Code's own estimate from its price table; the Console's [billing page](https://platform.claude.com/settings/billing) has the real ones and the balance.

**Subscriber API credit.** A Max or Team plan comes with monthly API credit for a Console organisation linked to the plan; a key from that organisation spends it first. OAR counts those turns in its estimate like any other, but it cannot see which pool paid, the credit or what you bought, nor how much of either is left.

What stays on the relay host and what goes to Anthropic:

- The key stays in the relay database and is never sent to browsers: the tab only says that one is saved. The relay uses it itself for `GET /v1/models` only, and sends it to `https://api.anthropic.com` and nowhere else. It reaches only the workers of Claude API chats, under tmux through a file only the relay's user can read. A new key stops the workers that run on the old one.
- The agent's own commands can read the key from their environment, as with any key a CLI holds. The relay replaces the key's text with `[redacted]` in everything a worker posts and in its log; that keeps it out of what the relay stores and shows, but does not keep it from the agent.
- Everything the agent reads and writes as part of a turn goes to Anthropic, as in a subscription chat.

## Claude Cloud

*On oar.sh: [Claude Cloud](https://oar.sh/docs/providers/claude-cloud/)*

**Experimental**, and off by default.

A Claude Cloud chat runs Claude Code in a sandbox at Anthropic instead of on the relay host. The sandbox works on its own clone of a GitHub repository: it sees what is pushed to GitHub and nothing on the host, and its results come back as branches the agent pushes. The chat is billed to the Claude account the relay host's Claude CLI is logged in to. In OAR it is a conversation like the others: the reply streams in, questions arrive as cards, and it works from the phone.

**What it needs.**

- The Claude CLI on the relay host, logged in with a claude.ai account (**⚙️ Settings → Providers → Claude → Relogin**, or `claude` on the host). The same login serves Claude chats.
- GitHub connected to that Claude account: [claude.ai/connect-github](https://claude.ai/connect-github).
- The Claude GitHub app allowed on every repository a cloud chat should work on (GitHub → Settings → Applications → Claude → Configure).

**Enabling.** Turn on **⚙️ Settings → Providers → Claude Cloud → Enable Claude Cloud for New Chat**. It is off by default, and it is refused while the host has no Claude login. The tab then shows:

- the account the chats are billed to, and where the relay reads the login from and until when it is valid. The login itself is changed on the Claude tab (**Claude login** jumps there);
- **Cloud environment**: the environments of the account. With none saved, the relay takes the first active one and saves it. An account without any gets its default one when you open [claude.ai/code](https://claude.ai/code) once;

Switching Claude Cloud off takes it out of **New Chat**. Cloud conversations that already exist keep working.

**Starting a chat.** Choose **+ New Chat** (**+ New** or **New** in a narrow list, **New** on a phone) **→ Provider → Claude Cloud**. The folder picker stays, but here it only fills in two fields, which you can also pick from a list or type yourself:

- **Repository**: read from the folder's `origin` remote (or the remote of its upstream branch). With the field focused, OAR lists the repositories the Claude GitHub app can reach for the account (read from Anthropic, kept for a minute; **↻** next to the label reads it again), the ones used in earlier cloud chats on this relay first and marked "used here"; typing filters the list by `owner/name`, arrow keys and Enter pick, Escape closes. `owner/repo` or a GitHub URL, https or ssh, can still be typed or pasted; only GitHub repositories are accepted.
- **Branch**: the folder's current branch; a repository picked from the list brings its default branch. With the field focused, OAR offers the repository's branches as the relay host's git sees them (`git ls-remote`, with the host's own GitHub login; the host's `OAR_CLAUDE_CLOUD_BRANCH_LOOKUP=off` turns this off). When the host cannot read them the field is a plain text field. Leave it empty for the repository's default branch.

Under the fields OAR warns about what the cloud clone will not have: commits that are not pushed, a branch without an upstream, uncommitted changes. It also says when the folder is no git repository or has no GitHub remote, when the Claude GitHub app has no access to the repository in the field (the cloud would refuse the first message), and when no cloud environment is set. There is no reasoning effort to choose. The cloud session itself is created by the first message.

**What works.**

- The reply streams in as the agent writes it, with thoughts, tool activity, subagent bubbles and the steps of the sandbox starting up
- Questions from the agent (`AskUserQuestion`) as question cards, multi-select included; a tool that asks for permission gets an **Allow** / **Deny** card. A card answered on claude.ai closes in OAR
- **Stop** interrupts the cloud turn. If the cloud does not confirm within 30 seconds, the turn ends in OAR with a note that the agent may still be working there
- Image attachments (JPEG, PNG, GIF or WebP, up to 5 MB each), sent inline
- Follow-up messages go into the same cloud session, also after it has been idle for a long time
- A restart of the worker or the relay in the middle of a turn does not send your message twice: the new worker finds the turn in the session's event log and follows it, and a turn that finished in the meantime is answered from the log. A dropped connection to the session is reopened where it broke off
- The **cloud line** above the composer: the repository, the branch, a link to the session on claude.ai, one **⇡ branch** link per branch the agent pushed (it opens GitHub's comparison with the branch the chat started from) and what the session has cost so far. The **︙** menu has **☁️ Open on claude.ai**
- [Commit attribution](#claude-agent-sdk): commits and pull requests the agent makes in the sandbox end with what the Claude tab's setting says (**OAR**, **vanilla** or **off**), from the first message on, and a change reaches the sandbox with the next message. In OAR mode the `Claude-Session` link to claude.ai is left out too. A chat started from a folder follows that folder's override, and its **🧠** modal has the select. The commit's author is still the sandbox's git identity (`Claude`); the setting covers the lines at the end
- A turn the session starts by itself — the agent's closing turn when its background work outlived the hold, or a message you sent on claude.ai — appears in the chat as a continuation reply, with a line saying where it came from; the worker keeps the session's event stream open for that
- A turn the cloud refuses at the Claude usage limit is paused like a local Claude turn (a note with the reset time, the banner, and the work carries on by itself after the reset); the limit warning before it appears in the tool activity
- Deleting or archiving the conversation archives the cloud session at Anthropic; nothing is deleted there
- A **Claude Cloud** card in **Check Usage** with the account's cloud credit and the cost Anthropic reports for this relay's cloud sessions, and the **🧠** button for the session's context use (see [Usage and context](web-ui.md#usage-and-context))
- A failure the relay can name says what to do: log in again, connect GitHub, give the Claude GitHub app access to the repository, choose an environment

**What does not.**

- No relay modes, no reasoning effort and no context size: the composer's **⚙** settings show only **Model**, and its label only the model. The model is chosen in **New Chat** and can be changed between turns in the composer like a local Claude chat's (the sandbox switches before the next message)
- No mid-turn steering: a message sent during a turn waits for the turn to end
- Nothing from the relay host reaches the sandbox: attachments other than images are refused, there is no working directory to change and no **Session** folder to browse
- No relay tools inside the sandbox: no `preview`, no `relay_tool`, no media embedded by host path
- No background task panel

**Started by an agent.** An agent in another session can start a cloud chat with the `relay_tool` tool, naming the repository and, if it wants one, the branch (`repo` and `branch`): an agent on a [paired relay](agents-together.md#remote-relays), under the rules for starting any session from there, or an agent on this relay once [agent sessions](agents-together.md#agent-sessions) are switched on. The same checks apply as in **New Chat** (the provider is on, an environment is set, the repository is on GitHub). Without a requested model it gets the calling session's model when the cloud offers it; else it is refused with the models on offer. It can also read, prompt, wait for and stop a cloud chat you created.

**What OAR does with the Claude login.** Claude Cloud uses the login the Claude CLI keeps on the relay host (`.credentials.json` in `~/.claude`, or in `CLAUDE_CONFIG_DIR`) to call the Anthropic API endpoints the Claude CLI itself uses for cloud sessions and account usage. **These endpoints are not a documented public API.** Anthropic can change them without notice; cloud chats and the live usage figures then fail with a note until OAR is updated. If you are not comfortable with a program other than the CLI using its login this way, leave the provider off.

- The relay and its cloud workers only **read** the access token. It is sent as the bearer token to `https://api.anthropic.com` and to no other host. (OAR's own tests point the client at a fake API on the same machine; that setting accepts a loopback address and nothing else.)
- It is held in memory only. It is never written to the database or to a log, never sent to the browser and never put into an error message. Each cloud worker reads the credentials file itself, so nothing is passed along at launch.
- It is never refreshed by OAR, and the refresh token is never used. The CLI keeps its own login fresh; when the token has run out, the relay — and a cloud chat's worker, through the relay — reads the file again and at most once in five minutes has the CLI check its own login (`claude auth status`, which refreshes a login whose refresh token is still good), then retries. A login that is still expired ends the turn with a note to log in again.
- While the switch is off, the relay asks Anthropic for nothing with this login: it lists no environments and reads no account usage. Only a cloud conversation from before still talks to its session, when you write to it, delete it or archive it.
- The provider is off by default. Switching it on is the consent for all of the above.

`CLAUDE_CODE_OAUTH_TOKEN` in the relay's environment is used instead of the credentials file when it is set. That is the one case in which the relay passes the login on, and only to Claude Cloud and Claude workers: under tmux they get the variable through a file only the relay's user can read, which the worker's shell reads once and deletes. Workers of other providers are started without it, with or without tmux (see [Environment variables](configuration.md#environment-variables)).

## Cursor (Agent SDK)

*On oar.sh: [Cursor](https://oar.sh/docs/providers/cursor/)*

Paste your Cursor API key in **⚙️ Settings → Providers → Cursor**; **Enable Cursor for New Chat model selection** is on once a key is saved. Saving the key runs model discovery and also discovers each model's supported reasoning-effort tiers; use **🤗 Select Models → Cursor SDK** to choose which models appear in the composer.

The Cursor SDK is not part of OAR's package: the relay downloads it from npm when you save the key, or at the first Cursor chat if it is still missing (40–50 MB; see [Agent SDKs](install.md#agent-sdks)). The **Cursor SDK** row in the tab shows its state and the pinned and installed version, with the install log and **Retry** or **Reinstall**. Cursor publishes no build for Windows on arm64, Android, 32-bit ARM or FreeBSD: there the row says *Not available on this platform*.

What Cursor conversations support:

- Per-message model and reasoning effort — effort tiers come from per-model discovery, and `none` means the model's default behavior
- All four relay modes — `plan` uses the SDK's native plan mode and produces a **Plan ready** board; `ask` and `autopilot` ride as instructions on the message text, injected only when the mode changes
- Live reply streaming, question cards, and **Stop** to abort the running turn
- The browsable **Session** root points at the worker's per-session agent store, created on the session's first turn
- Expired cached agent handles are recreated and retried automatically once — a second auth failure means the API key itself is invalid

Like Claude, Cursor turns are not included in the Copilot usage line and no usage line is attached to their replies. Cursor spend is tracked separately in **Check Usage**; set your monthly pool allowances and billing reset day under **⚙️ Settings → Providers → Cursor → Cursor monthly plan allowance**. The optional **Dashboard session token** in the same panel unlocks the live *Plan usage (total)*, *Auto + Composer* and *API* bars; it is detected automatically from the host's Cursor IDE login when there is one, and headless hosts can set `CURSOR_SESSION_TOKEN` instead.

## Grok (CLI ACP)

*On oar.sh: [Grok](https://oar.sh/docs/providers/grok/)*

Turn on **⚙️ Settings → Providers → Grok**. The relay drives the Grok CLI on the host. It signs in with, in this order: an **xAI API key** saved in the same tab, `XAI_API_KEY` in the relay's environment, or whatever account that CLI is signed in to (`grok login`). Under tmux (Linux, macOS), with neither key set, an `XAI_API_KEY` in your `~/.profile` or the tmux server's environment comes before that login; the tab cannot see it and still names the login. A saved key stays on the relay (the tab shows only whether one is saved and which credential is in use) and reaches Grok chats only. Saving another key or removing it restarts the running Grok chats with their next message.

The same panel manages both the CLI and the account:

- The **Grok CLI** row installs or updates the CLI itself — see
  [Installing a provider CLI from the relay](#installing-a-provider-cli-from-the-relay).
- **Sign in** starts the CLI's device-code login on the relay host and brings it to the browser: the
  x.ai authorization link appears inline with a **Copy link** button, and the `XXXX-XXXX` code is
  shown next to it so you can check it against what the browser displays. Open the link on any
  device, confirm, and the panel flips to signed-in **by itself** — nothing is pasted back through
  the relay, because the CLI polls x.ai and finishes on its own. Model discovery re-runs straight
  after, so switching accounts needs no relay restart. The flow is pushed over the socket: start it
  on one device, finish it on another, and closing the modal does not lose it.
- **Sign out** asks for confirmation first and tells you how many Grok workers are running. Running
  sessions keep the previous token until their worker exits.

The relay holds no Grok secret: the device code is public by design, and the token is written by the
CLI straight into `~/.grok/auth.json`. Running `grok login` on the host still works as before.

Grok conversations support live reply streaming, thoughts, plan boards, subagent lifecycle chips,
**Stop**, session resume across worker restarts, per-turn context metrics, and the live weekly quota
bar in **Check Usage**. The preview and `relay_tool` tools come from OAR's MCP server (the Grok CLI names
them `oar__preview` and `oar__relay_tool`); a new chat's first prompt waits until that server is connected,
10 seconds at most. The CLI cuts a tool result above a byte limit; OAR starts it with 65,536 bytes
(`GROK_MAX_MCP_OUTPUT_BYTES`), and a value in the worker's environment wins (see
[environment variables](configuration.md#environment-variables)). The model is fixed per conversation (ACP has no mid-session switch), and question cards are not available — the protocol has no ask-user surface.

## DeepSeek

Paste your DeepSeek API key in **⚙️ Settings → Providers → DeepSeek**; **Enable DeepSeek for New Chat model selection** is on once a key is saved. Saving the key asks DeepSeek which models it serves (`GET /models`), and **🤗 Select Models → DeepSeek** chooses which of them appear in the composer. Without an answer from DeepSeek the tab offers `deepseek-flash` and `deepseek-v4-pro`.

A DeepSeek chat runs Claude Code on the relay host, the build bundled with the Agent SDK, against DeepSeek's [Anthropic-compatible API](https://api-docs.deepseek.com/guides/anthropic_api). The agent works in the chat's folder with Claude Code's tools, and DeepSeek's model does the thinking. The turns are billed to the DeepSeek account the key belongs to. The relay downloads the Agent SDK when you save the key, unless a Claude or Claude API setup already did (see [Agent SDKs](install.md#agent-sdks)); the tab has the same **Claude Agent SDK** row as the Claude tab.

What DeepSeek conversations support:

- All four relay modes. `plan` produces a **Plan ready** board, as in a Claude chat.
- Tools on the relay host, question cards (including multi-select), sub-agents, live reply streaming with thoughts, **Mid-turn steering**, **Stop**, and background tasks in the composer's task panel. The preview and `relay_tool` tools are there as well.
- Per-message reasoning effort: `low`, `high` or `max`, with `high` the default. A changed effort restarts the session's Claude Code between turns; the conversation continues where it was. DeepSeek's thinking cannot be switched off from OAR, because Claude Code never asks DeepSeek for that. An effort of `none` coming from another relay runs as `low`.
- Switching models between turns, which restarts the session's Claude Code like an effort change. `deepseek-v4-pro` takes no images: an image you attach goes to it as a file path, and a switch to it is refused once the chat holds images.
- Sub-agents run on the chat's model: one the agent asks for as "opus" or "sonnet", or without a model, gets the chat's model; one asked for as "haiku" gets DeepSeek Flash. Their badges name the DeepSeek model.
- Context metrics with DeepSeek's 1M window (1,048,576 tokens, which the **Context window** field in the composer's **⚙** settings shows as `1.05M`). The chat compacts at 400K tokens unless you set another window in the **🧠** modal.
- Session continuity across worker restarts.
- Commit attribution: commits end with `Co-authored-by: Open Agent Relay (DeepSeek Flash) <no-reply@oar.sh>`, with the name of the model in use. **Off** on the DeepSeek tab leaves the line out. A folder's override from the **🧠** modal applies as for Claude; its *vanilla* setting is read as OAR, because Claude Code's own lines would credit Claude.
- A turn that DeepSeek refuses because the balance is used up or the key is not accepted ends with a note and buttons: **Top up DeepSeek** and **DeepSeek settings**.

What stays on the relay host and what goes to DeepSeek:

- The key stays in the relay database and is never sent to browsers. It reaches only the workers of DeepSeek chats, under tmux through a file only the relay's user can read. Inside a worker it becomes Claude Code's bearer token for DeepSeek's endpoint and nothing else.
- Claude Code in a DeepSeek chat keeps its state (sessions, transcripts, settings) in `deepseek-claude` in the relay's data folder. Your own `~/.claude` stays out of it: the host's Claude login, global skills, plugins and MCP servers are not used. The repository's own `CLAUDE.md` and `.claude/` folder still apply, except for hooks.
- No hooks and no status line command run in a DeepSeek chat: not those in `deepseek-claude`'s or the chat folder's settings, and not a plugin's, and a settings file's `disableAllHooks: false` doesn't turn them back on. They would run as the relay's user with the key in their environment. Hooks in managed settings, the host administrator's, still run.
- Deleting a DeepSeek chat removes its Claude Code session from `deepseek-claude`: the transcript, the session's folders, the files its stopped Claude Code left (its registration, hook environment and shell snapshot), and the project folder once no other session uses it. The spend it added stays in the DeepSeek card's totals.
- The relay switches off Claude Code's own traffic to Anthropic (updates, telemetry). With that, a DeepSeek turn talked to DeepSeek only (measured 2026-10-24).
- Everything the agent reads and writes as part of a turn goes to DeepSeek: the prompts, the files it opens and the output of its commands.
- DeepSeek gets the same session context as any Claude Code chat: the system prompt with the folder's path, the date and the git status of the folder's repository (branch, recent commits, changed files), the `CLAUDE.md` files and the tool results.
- Claude Code's WebSearch runs on DeepSeek's Search API: DeepSeek bills each search from 2026-10-31, and the DeepSeek card counts them. WebFetch does not: Claude Code fetches the page itself from the relay host and has the helper model (DeepSeek Flash) summarise it. That costs Flash tokens, booked like any other turn's, and no fetch request.

The **Advanced** section of the tab takes another base URL, for a proxy for example. It must be `https:`, or `http:` on the same machine. The key is sent to that address and nowhere else.

Like Claude chats, DeepSeek turns are not included in the Copilot usage line. The Claude plan limits and the usage-limit pause do not apply to them either.

## Tool selection per provider

A session's tool selection (Settings → **Tools**, and the **🧰 Tools** tab of a session) applies to Copilot, Cursor and Grok sessions as well as to Claude ones. **Copilot**: `relay_tool` is left out of the session's tools when it is off, and the built-in tools of a kind that is off (shell, edit files, read files, web, sub-agents, skills) are excluded from the session, so the model is not offered them. A request for one that still comes (a custom sub-agent keeps the tools its own definition names) is refused. Copilot has no `preview` tool; with `preview` off its instructions leave the preview section out, and the relay refuses the localhost preview API for that session. **Cursor**: `relay_tool` and `preview` are left out of the agent's tools, and Cursor's own tools of a kind that is off are taken out of the agent's toolset (Cursor has no skills tool; its image generation counts as edit files, since it writes the picture into the workspace). Cursor sub-agents keep their own tools unless sub-agents are off too. **Grok**: OAR's MCP server lists only the tools that are on, and with both off Grok gets no OAR server; Grok's own tools cannot be switched. Those built-in kinds show **—** in Settings → Tools and are greyed out in the session's tab. A change applies from the session's next turn: Copilot resumes its session with the new tools, Cursor makes a new agent handle on the same agent, and Grok restarts its CLI and loads the same session, so the conversation keeps its history.

## Installing a provider CLI from the relay

Grok runs as a CLI on the relay host, Claude's login is managed with the Claude Code CLI there, and
the Copilot SDK comes with the Copilot CLI. The failure mode used to be a dead end: a turn fails with *"Grok CLI was not found on PATH"* and
the only fix is a shell on the host — the one thing the relay exists to avoid. The Copilot, Claude, and Grok sub-tabs therefore carry a CLI row at the top:

```
Grok CLI    not installed                                    [ Install ]
Grok CLI    1.0.13 · ~/.grok/bin/grok · native · up to date  [ Update  ]
```

- **Install** asks for confirmation first, naming the exact command and the directory it writes into.
  The commands are the vendors' own one-liners (`curl -fsSL https://x.ai/cli/install.sh | bash`,
  `curl -fsSL https://claude.ai/install.sh | bash`, or their PowerShell equivalents on Windows) and
  they are hardcoded in the relay — nothing you type reaches a shell. They run as the relay user,
  into your home directory, never under sudo.
- The output streams into the panel live, and the log survives closing the modal or watching from
  another device. One install at a time, relay-wide.
- When it finishes, the relay resolves the binary, wires it into the environment it launches workers
  with, and remembers it across restarts. New Grok sessions use it at once, with no relay restart;
  sessions already running keep the binary they started with. Claude sessions run on the installed
  CLI, rather than on the build bundled with the Agent SDK, only after the next relay restart.
- **Update** runs the CLI's own updater (`grok update`, `claude update`), not the install script again.
- If your Claude was installed with npm into a folder the relay user cannot write, `claude doctor`
  says so and the button becomes **Switch to native installer** — Anthropic's own recommended fix.
  The npm copy stays where it is; the native build takes precedence on PATH.
- **Copilot** installs with GitHub's install script on Linux and macOS (fetched from
  `https://raw.githubusercontent.com/github/copilot-cli/main/install.sh`) and with
  `npm install -g @github/copilot` on Windows; **Update** runs `copilot update`.
  - The script runs without a terminal, so it never asks to edit your shell profile, and it installs
    `copilot` into `~/.local/bin` (the relay finds it there even when that folder is not on your PATH).
  - Nothing is installed unless the script checked the download against the release's checksum file.
    The script itself would skip that check when the checksum file cannot be fetched or the host has
    no `sha256sum` or `shasum`; the relay then fails the install instead and leaves any earlier
    `copilot` in place. On Windows npm checks the package against the registry's integrity hash.
  - The SDK only exists after the CLI's first run, so after an install or an update the relay runs
    `copilot --version` once (it unpacks the CLI's package, which can take several seconds) and
    counts the install as done only when it then finds the SDK folder. A Copilot chat started after
    that uses it, without a relay restart.
  - `copilot update` writes to your user cache, never to the folder the CLI is installed in, so it
    works for a CLI installed with npm, Homebrew or into a system folder too. Such a copy is not
    reinstalled or removed from the panel; the row says so.
  - Log in once in a terminal on the relay host: run `copilot` and follow its login.

When a turn fails because a CLI is missing or signed out, the failed reply itself carries the fix as
a button — **Install Grok CLI**, **Sign in to Grok**, **Claude settings** — which opens the right
panel and, for an install, the same confirmation sheet.

## Models

*On oar.sh: [Models and reasoning](https://oar.sh/docs/providers/models-and-reasoning/)*

The **Model** field in the composer's **⚙** settings is the union of every enabled provider's catalog, filtered to the models the active conversation's provider can actually serve:

- **Copilot** models are discovered from the installed Copilot CLI runtime a few seconds after the relay starts, and refreshed by the sessions that run on it. Each model shows the reasoning efforts and context window the runtime reports. The list starts with `auto`, then groups models by vendor (OpenAI, Anthropic, Google, xAI, Microsoft, Azure OpenAI, Moonshot AI, then any others alphabetically), newest version first. Before the first discovery, a fresh relay offers a curated set: `gpt-5.4`, `gpt-5.4-mini`, `gpt-5.3-codex`, `claude-sonnet-4.6`, and `claude-haiku-4.5`.
- **OpenAI (BYOK)** models are discovered from `/v1/models` when the key is saved or re-enabled.
- **Claude** models are discovered from the Agent SDK when the provider is enabled. Bracketed `[1m]` long-context variants (such as `claude-opus-5[1m]`) do not appear as separate entries; they surface as a 1M option in the composer's **Context window** field for the base model.
- **Claude API** models are discovered from Anthropic's `/v1/models` with the key when it is saved, the provider is re-enabled, or on **Refresh models**. Before the first discovery the Claude provider's list is used, and when discovery fails the stored list is kept. `[1m]` variants work as for Claude.
- **Claude Cloud** has no discovery of its own: its picker offers the Claude provider's models under their plain ids.
- **Cursor** models (and their per-model reasoning-effort tiers) are discovered when the API key is saved or the provider is re-enabled.
- **Grok** models are discovered from the Grok CLI over ACP when the provider is enabled, after a sign-in, and after a CLI install from the panel.
- **DeepSeek** models are discovered from DeepSeek's `/models` when the key is saved, the provider is re-enabled, or the base URL changes. When discovery fails the stored list is kept, and before the first discovery the tab offers `deepseek-flash` and `deepseek-v4-pro`.

**A new chat always names its model.** New Chat sends the model it shows; `POST /api/conversation/bootstrap` without a `model` (and a first `/api/message` that creates the chat) is refused with 400 `MODEL_REQUIRED` and the models on offer in `supportedModels`, for every provider. A message to an existing chat without a model keeps that chat's own model; an old chat that has none is refused with "Choose a model in ⚙" (409 `CONVERSATION_MODEL_REQUIRED`) and never given another model, and a turn of such a chat queued another way (a schedule, a relay event, a plan card) fails with the same note (`relay.model-required`). No provider has a default model: the provider tabs have no default-model field, and discovery lists only what the provider reports.

On upgrade, once, each live chat that had no model of its own keeps its provider's former default as its own model (migration 0056): the default its provider tab last saved, or, when it saved none or one that is not a valid model id, the built-in default the tab fell back to (Claude `claude-sonnet-5`, Claude Cloud `claude-sonnet-5-5`, Cursor `composer-2.5`, DeepSeek `deepseek-flash`, Grok `grok-4.5`, OpenAI `gpt-4o`; Claude API the model it worked out from its own and Claude's models). Archived chats and Copilot chats are left as they are; the relay log names how many of each provider it stamped and left. A Copilot chat left so takes the model the composer shows on its next send from the web UI; another send that names no model gets "Choose a model in ⚙", save that one through the message route runs on the model the chat's last message named, when there is one.

Use **🤗 Select Models** to choose which variants show up in the composer, then **💾 Save enabled models**; **Refresh** reruns discovery for every enabled runtime. The modal has one tab per runtime — **Copilot**, **OpenAI**, **Claude SDK**, **Claude API**, **Cursor SDK**, **Grok**, **DeepSeek** — and each tab lists only the models that runtime serves; there is no cross-runtime switching inside a conversation. Claude Cloud has no tab there.
