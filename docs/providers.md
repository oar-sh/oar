# Providers

The runtimes OAR drives, what each needs, and what each conversation can do with it. This is the detail behind the [README](../README.md#runtimes); the most complete guide is [Providers on oar.sh](https://oar.sh/docs/providers/overview/).

The runtime (called the *provider* in the UI) is chosen in **New Chat** and then fixed for that conversation, also before its first message: the composer offers only that provider's models, its label starts with **🔒**, and the note under **Model** in its **⚙** settings states this — `🔒 Session locked to GitHub Copilot / OpenAI / OpenAI Image / Claude SDK / ☁ Claude Cloud / Cursor SDK / Grok / DeepSeek / Qwen Image models.`, colour-coded per provider; a Claude API chat reads `🔒 Session locked to Claude API models.` For another provider, start a new chat. The one change a chat can make is a Claude chat's billing, between your subscription and the Claude API key (see [Claude API](#claude-api)). OpenAI and Grok sessions also pin one exact model once the first message is sent, which the note names in parentheses and the **Model** field shows as a disabled `🔒` entry.

No conversation moves to another provider when a provider is switched off or loses its key: switching a provider off takes it out of **New Chat**, and a conversation that has no message yet keeps its provider. Its first message then goes as in a started chat of that provider: a Copilot chat refuses it while Copilot is off, a Claude API chat fails it with its note, and the others fail at the worker once their key is gone. Removing the OpenAI, Cursor, DeepSeek or Claude API key is refused as long as any conversation of that provider, archived ones and OpenAI Image chats included, has a message or a queued one; switch the provider off instead.

| Runtime | Enable via | Auth | Notes |
| ------- | ---------- | ---- | ----- |
| **Copilot** | ⚙️ Settings → Providers → Copilot → **Enable GitHub Copilot**; the tab also installs the CLI. Log in once with `copilot` in a terminal on the relay host | the relay host's Copilot CLI login | A headless Node worker per conversation, on the SDK that comes with the Copilot CLI. The only runtime that reports Copilot usage |
| **OpenAI (BYOK)** | ⚙️ Settings → Providers → OpenAI API | your API key, stored in the relay database | Runs the Copilot runtime against an OpenAI-compatible endpoint; needs the Copilot CLI installed on the relay host |
| **OpenAI Image (BYOK)** | ⚙️ Settings → Providers → OpenAI API | the same key | The relay calls the OpenAI Images API itself; a chat whose replies are images |
| **OpenAI API** (Codex engine) | ⚙️ Settings → Providers → OpenAI API, the OpenAI key and **OpenAI API chats in New Chat (Codex engine)** | the same key, which only OAR holds | OpenAI's Codex engine (`codex app-server`), installed by the relay, one process per conversation; Linux x64 and Windows x64 (see [OpenAI API](#openai-api)) |
| **Codex** (ChatGPT plan) | ⚙️ Settings → Providers → Codex, **Sign in with ChatGPT** and **Codex chats in New Chat** | your ChatGPT account, **signed in from the panel** | The same Codex engine as OpenAI API chats, on your ChatGPT plan's limits instead of an API key; Linux x64 and Windows x64 (see [Codex (ChatGPT plan)](#codex-chatgpt-plan)) |
| **Claude (Agent SDK)** | ⚙️ Settings → Providers → Claude | the relay host's Claude login, **switchable from the panel** | A dedicated Node worker per conversation. The Claude Code CLI can be installed and updated from the panel |
| **Claude API** | ⚙️ Settings → Providers → Claude API | your Claude Console API key, stored in the relay database | The Claude worker on the key instead of the host's Claude login; billed to the Console organisation the key belongs to. A Claude chat can switch between the two |
| **Claude Cloud** | ⚙️ Settings → Providers → Claude Cloud (off by default) | the relay host's Claude login (a claude.ai account), read from the Claude CLI | Claude Code in a sandbox at Anthropic, on a clone of a GitHub repository. Results come back as pushed branches; billed to that Claude account. Uses API endpoints that are not a documented public API (see [Claude Cloud](#claude-cloud)) |
| **Cursor (Agent SDK)** | ⚙️ Settings → Providers → Cursor | your Cursor API key, stored in the relay database | A dedicated Node worker per conversation through the Cursor Agent SDK |
| **Grok (CLI ACP)** | ⚙️ Settings → Providers → Grok | the relay host's Grok CLI login, **sign in and out from the panel** | Drives the Grok CLI's `grok agent stdio` over ACP. The CLI can be installed and updated from the panel |
| **DeepSeek** | ⚙️ Settings → Providers → DeepSeek | your DeepSeek API key, stored in the relay database | Runs Claude Code (bundled with the Agent SDK) on the relay host against DeepSeek's Anthropic-compatible API; billed to the DeepSeek account |
| **Antigravity (Google AI plan)** | ⚙️ Settings → Providers → Gemini → Antigravity (agy) | your Google account, **signed in from the panel**; agy keeps the login | Drives Google's `agy` CLI, which you install yourself, over ACP; OAR checks its exact version and checksum before every start. Billed to your Google AI plan (see [Antigravity (Google AI plan)](#antigravity-google-ai-plan)) |
| **Gemini API** | ⚙️ Settings → Providers → Gemini → API key | your Gemini API key from Google AI Studio, stored in the relay database | Runs Claude Code (bundled with the Agent SDK) on the relay host on Gemini models, through a bridge in the worker; billed to the key's Google account (see [Gemini API](#gemini-api)) |
| **Qwen Image** | ⚙️ Settings → Providers → Qwen Image | your Alibaba Cloud Model Studio API key and workspace id, stored in the relay database | The relay calls Model Studio's image API itself; a chat whose replies are images. Its worker runs no agent SDK and needs no CLI (see [Qwen Image](#qwen-image)) |

## What the agent SDKs contact

OAR itself sends nothing anywhere but the update check, which is off until you enable it (see [Security notes](security.md)). The agent SDKs it runs, and the CLIs that come with them, talk to their own services from the relay host whenever a chat of theirs runs:

- **Copilot** (the Copilot CLI and the SDK that comes with it): GitHub's Copilot service, on the host's Copilot CLI login. OpenAI (BYOK) chats run the same runtime against the OpenAI-compatible endpoint you configured.
- **Claude, Claude API and DeepSeek** (`@anthropic-ai/claude-agent-sdk`, which brings Claude Code): Anthropic's API, on the host's Claude login or on the Claude API key; DeepSeek chats on DeepSeek's endpoint instead. In Claude and Claude API chats Claude Code also makes its own calls to Anthropic (update checks, telemetry, error reports) as it does anywhere; a DeepSeek chat switches those off (see [DeepSeek](#deepseek)).
- **Cursor** (`@cursor/sdk`): Cursor's backend (`api2.cursor.sh`), on your Cursor API key; the agent runs there, and its tools run on the relay host through the SDK. The SDK carries Statsig's JavaScript client, a dependency it pins, to read feature flags; in the version OAR ships, that client starts with its event logging off and its own network traffic blocked, and takes its flags from Cursor's backend. Package scanners still list it as telemetry. There is no setting to leave it out short of not using Cursor: the relay downloads the SDK only once Cursor is set up or used.
- **OpenAI API** (Codex engine, `@openai/codex`): nothing on its own. Its only model provider is a loopback endpoint in OAR's worker, which adds the OpenAI key and passes its Responses calls on to the OpenAI base URL you saved. OAR's config for it turns off Codex's analytics, feedback, telemetry export and update check. OpenAI API chats get no ChatGPT login; that sign-in is for Codex chats only.
- **Codex** (ChatGPT plan, the same `@openai/codex`): OpenAI's services, on the ChatGPT account Codex is signed in to. OAR's config turns off the same analytics, feedback, telemetry export and update check (see [Codex (ChatGPT plan)](#codex-chatgpt-plan)).
- **Antigravity (Google AI plan)** (Google's `agy` CLI, which you install): Google's services, on the Google account agy is signed in to. OAR starts its chats, sign-in and sign-in check with `--disable-telemetry`; only **Check quota now** runs `agy usage`, which has no such switch and sends Google telemetry (see [Antigravity (Google AI plan)](#antigravity-google-ai-plan)).

None of them comes in OAR's package. The Copilot CLI and agy are yours to install, and the relay downloads the Claude, Cursor and Codex SDKs from npm only for a provider you set up or use (see [Agent SDKs](install.md#agent-sdks)).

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

OpenAI (BYOK) and OpenAI Image keep their own switch: they need the Copilot CLI, not Copilot's switch or its login, and the OpenAI API tab says *Needs the GitHub Copilot CLI* with an **Install** button while the CLI is missing.

Copilot turns report their own per-turn billing to the relay, which appears as the **Last SDK worker turn** section on the Copilot card in **Check Usage**. The card's meters come from the account-level quota API.

## OpenAI (BYOK) and OpenAI Image

*On oar.sh: [OpenAI](https://oar.sh/docs/providers/openai/)*

Save your key in **⚙️ Settings → Providers → OpenAI API**, together with an optional **Base URL** (default `https://api.openai.com/v1`). **OpenAI image and text models in New Chat** (billed per call to your API key) is on once a key is saved, and saving discovers the endpoint's models from `/v1/models`. The status under the key says whether the key works: *saved, not tested yet* until a call is made with it, then the result of the last real call (the model list, an image turn or a pipeline's audio step), with OpenAI's error when it failed (never any part of the key). A new key or base URL is untested again.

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

The relay stops image turns at a daily cap, **USD 5** unless you change it in **Daily image cap (USD)** under **⚙️ Settings → Providers → OpenAI API** and press **Save cap** (0 means no cap, else 0.01 to 10,000, two decimals); the line under it shows today's spend, this month's and what is in flight. The day is the relay's local day. Before each request goes out, the relay adds that request's estimate to what today already cost, the estimates and unknown-price stand-ins included (on purpose, unlike the Claude API cap, which counts priced spend only), and to the requests still running; above the cap the request is not sent and the turn ends with a note (`OPENAI_IMAGE_DAILY_CAP_REACHED`). From 80 % on, the reply line ends with today's figure (`· today USD 4.10 of 5.00 (82 %)`) and image chats show it above the composer; once the cap is reached that line turns red and says so. Once the cap is reached, a new message to an image model is refused before it is queued, for you and for agents alike; a running turn finishes, and other models are never affected. **Allow past the cap for today** in the same place (**Allow for today** once the cap is reached) lifts the cap until midnight relay time, and **Stop allowing** sets it back; only you can set them there, a paired relay cannot.

**Presets.** An image chat's composer has a **Preset** select with five built-ins (Draft square 1024x1024 low; Photo landscape 1536x1024 medium; Portrait 1024x1536 medium; Wallpaper 4K 3840x2160 high; Sticker 1024x1024 medium, PNG, transparent background) and your own, saved with **Save as preset…** and deleted under **⚙️ Settings → Providers → OpenAI API** (at most 30, names of up to 40 characters, never a built-in's name). Picking one fills the fields so you see its values; a value the chat's model does not take is skipped, its field keeps what it shows, and the note under the select names it (`Not for dall-e-3: …`). **Save as preset…** asks for a name and keeps what the fields show; a name you already use asks before it replaces that preset. A preset sits between the chat's image defaults and the fields you set yourself: what you choose after picking it wins. A message keeps the options it was queued with, so changing a preset does not change messages already waiting. Agents name a preset as `image.preset` (see [Agents working together](agents-together.md#images-in-prompts-and-replies)).

Copilot lists `gpt-image-*` and `dall-e-*` ids that its runtime cannot serve: they are left out of Copilot's model list, and a Copilot chat on one, or a switch to one, is refused with `IMAGE_MODEL_NEEDS_OPENAI` and a pointer to an OpenAI Image chat.

Turns on your own key are counted in **Check Usage** on the Copilot tab, as **Tokens — own OpenAI key**, apart from the Copilot plan's figures and without a cost. OpenAI reports no cache writes, so that column reads "—".

## OpenAI API

**OpenAI API** in **New Chat** starts a chat on OpenAI's Codex engine, billed per call to your API key: Codex 0.174.0 (`codex app-server`) runs as the conversation's worker, with its own folder per conversation in OAR's data folder. It uses the OpenAI key and the switch **OpenAI API chats in New Chat (Codex engine)** in **⚙️ Settings → Providers → OpenAI API**, and the models of that key's list. Until that switch is first used it follows the Claude Code engine's switch, so an upgrade changes nothing. The entry is in **New Chat** once the key is saved and the switch is on; until the Codex engine is installed and verified, it reads **OpenAI API (Install the Codex engine in Settings → Providers → OpenAI API)**.

**Install.** Turning the switch **OpenAI API chats in New Chat (Codex engine)** on installs Codex into the relay's agent SDK folder; saving a key alone downloads nothing (see [Agent SDKs](install.md#agent-sdks)); the relay also installs it at start and at a chat's first turn when it is missing. There is a build for Linux x64 and Windows x64; on other platforms the chat does not start and says so. Before every start OAR checks the binary's sha256 against the list that comes with OAR and refuses a file that does not match, that another user can write, or that is not the version OAR expects; a Codex you installed yourself is not used.

**The key.** Codex gets no key and no login. Its only model provider is a loopback endpoint in OAR's worker, which adds the key and passes the call on. OpenAI's errors show as such in the chat: a key OpenAI refuses, an exhausted quota, a billing problem, a rate limit.

**Modes.** OAR answers every approval Codex asks for; you are never asked per call.

- **Plan:** every command runs inside Codex's read-only sandbox, with no network, **and** under OAR's command list: Codex asks OAR about every program the list names, the shells and common wrappers and interpreters, and OAR accepts only reading commands from a fixed list (git's `status`, `log`, `diff`, `show`, `blame`, `grep` and the like, and search programs such as `grep`) and declines every other command and every file change. A program neither list names may run without asking OAR, but only inside the read-only sandbox. On Windows, and on a host where Codex's sandbox self-test has failed or has not passed yet, plan mode declines every command Codex asks about, and Codex then asks about every command except the few reads it counts as safe itself. Ask, agent and autopilot work there as usual when you pick them.
- **Ask, agent and autopilot:** Codex runs with full access, as a Claude chat in agent mode does; OAR accepts every command it asks about, one at a time.

**Git and a repository's config.** A repository's config can name programs git starts: `core.fsmonitor`, `diff.external`, a diff driver's `textconv`, a clean or process filter (`filter.<name>.clean` / `.process`). In plan mode, git reads run without an external diff, textconv and fsmonitor (OAR asks for `git diff`, `log` and `show` with `--no-ext-diff --no-textconv` and `git blame` with `--no-textconv`, and tells Codex so), git's own `git-diff`, `git-log` and other `git-<name>` programs are asked about as their subcommands, and a repository whose files carry a git filter gets reads from objects only (`log`, `show`, `diff --cached`), no `status` or working-tree `diff`. In every mode, git commands Codex runs have `core.fsmonitor`, `diff.external` and `log.showSignature` switched off and `core.pager` set to `cat`, so Codex reads plain diffs; in a very large repository that relies on fsmonitor, git in a Codex chat is slower. A repository's own `.codex/` config and rules are never loaded.

**In the chat.** Steering a running turn, **Stop**, `/compact`, a model and effort change, image attachments, `relay_tool` and `preview` work as in other chats. A command Codex leaves running and a sub-agent it starts are rows in the [background task panel](web-ui.md#background-tasks); **Stop** on a row ends the command through Codex. What such work returns after the turn comes back to the chat. A relay restart resumes the conversation.

**Cost.** OAR prices each call to OpenAI from the usage OpenAI reports, cached input at its cached price, and books it for the chat; a model OAR has no price for is booked with its cost unknown. **Check Usage** counts them on the **OpenAI API** card, split by engine into **OpenAI API · Codex engine** and **OpenAI API · Claude Code engine (beta)**. **Monthly spend cap** in Settings → OpenAI API (with its own **Save cap**) covers both kinds together: once this month's booked cost reaches it, OAR refuses their calls to OpenAI until the 1st of the next month, and the card shows it as a meter. Empty means no cap; a cost OAR cannot read refuses the call too. The cap counts OAR's estimate, calls already running finish, and models OAR has no price for count nothing, so keep a limit on your OpenAI account as well. The same key spends outside this cap in [OpenAI (BYOK)](#openai-byok-and-openai-image) chats, OpenAI Image chats and pipelines' audio steps; the daily image cap above covers OpenAI Image chats only. Compaction (`/compact`, and Codex's own auto-compact) keeps the conversation and stays below 260K tokens, under OpenAI's long-context price step.

**Switching a chat's billing.** While you are signed in to Codex with **Codex chats in New Chat** on, and the OpenAI key is saved with **OpenAI API chats in New Chat (Codex engine)** on, a chat on the Codex engine has a **Billing** field with a `ChatGPT plan | API key` toggle in the composer's **⚙** settings, and a **Plan** or **API** word at the end of the composer's label. With only one side ready there is no toggle.

- The switch is made between turns and at once: OAR copies the chat's Codex thread file to the other side's folder, restarts the chat's Codex there and has it continue the thread. Only when that worked does the chat change; the answer comes with it. If any step fails, the chat stays on the billing it had, as it was, and the notice says so. The transcript notes each switch.
- It is refused, with the reason, while a turn or a background command of the chat runs (switch when it has finished, or stop it first), for an archived chat, when the other side is not ready, when the chat's model is not on the other side's list, and, for a move to the key, when this month's spend cap is reached. Messages cannot be sent for the moment the switch takes; ones already queued run on the new billing.
- Each turn is booked on the billing it ran on: turns on the plan count against the plan's limits and have no cost, turns on the key are priced and count against the **Monthly spend cap**. The chat's provider pill and its usage in **Check Usage** follow.
- The key never reaches Codex on the plan side and the sign-in never reaches Codex on the key side: only the thread file is copied. Only you switch, in the composer; an agent's request is refused.

**Tools.** In Settings → **Tools** the **OpenAI API · Codex engine** column switches shell commands and file edits (OAR declines them when off), web search and sub-agents (Codex starts without them when off; a change restarts Codex, which resumes the chat); Codex's reads cannot be switched, and the other kinds show **—**.

**Claude Code engine.** OAR can also run Claude Code on OpenAI's models with the same key, listed as **OpenAI API (Claude Code engine)**. Its settings are in the collapsed **Claude Code engine (beta)** group of the same tab. New chats of it are offered only with **Also offer the Claude Code engine in New Chat (beta)** (`openai_bridge_chats`, off by default) and **Claude Code engine chats in New Chat** on; existing ones keep working either way.

**Models.** Codex chats run the models of the OpenAI key's list. **🤗 Select Models → OpenAI API (Codex engine)** chooses which of them New Chat and the composer offer for OpenAI API chats, and **🤗 Select Models → OpenAI API (Claude Code engine)** the ones for Claude Code engine chats; **Refresh** there asks OpenAI for the key's list again.

## Codex (ChatGPT plan)

**Codex** in **New Chat** runs OpenAI's Codex on the relay host on your own ChatGPT plan. It needs no API key: its usage counts against the plan's 5-hour and weekly limits, which it shares with ChatGPT, and it has no API charges. It runs the same Codex build as [OpenAI API](#openai-api) chats, checked the same way before every start (Linux x64 and Windows x64), with the same chat features: steering, **Stop**, `/compact`, images, the relay modes, `relay_tool`, `preview`, and background commands and sub-agents in the task panel.

**Install.** The sign-in runs Codex on the relay host, so install it first: the **Codex** row at the top of **⚙️ Settings → Providers → Codex** installs it (**Install**, with the log, **Retry** and **Reinstall** as on the other SDK rows). It is the same install as OpenAI API chats', so installing it on either tab installs it for both.

**Sign-in.** In **⚙️ Settings → Providers → Codex**, **Sign in with ChatGPT** shows a code and a link: open the link on any device, a phone included, and enter the code within 15 minutes. ChatGPT refuses the sign-in with a code until **Device code sign-in** is switched on in ChatGPT → Settings → Security; the tab links there, and says so again if ChatGPT refuses. In a browser on the relay host itself, **Sign in on this machine** opens ChatGPT's sign-in page instead. The sign-in stays in one private folder of the relay, shared by all its Codex chats; OAR never reads it, and **Sign out** deletes it. Once signed in, **Codex chats in New Chat** switches the chats on and off, and **🤗 Select Models → Codex** chooses which of your account's models New Chat and the composer offer. A chat whose sign-in has ended says so and points to the Codex tab.

**Usage.** The **Codex** card in **Check Usage** shows the 5-hour and weekly limits as used and left, when each resets, your plan, and credits when the plan has a balance. Opening the tab reads the limits when the last reading is more than 5 minutes old, **Check now** reads them on a click, and Codex chats update them as they run. Signing out hides the card, and another account's figures are dropped.

**At the limit.** A turn ChatGPT refuses at the plan's usage limit is paused, not failed, like a Claude turn at the Claude usage limit: a note in the chat, the pause banner with **Resume now** and **Cancel**, and a follow-up held until the reset the last reading named. At the 5-hour limit the turn carries on by itself after the reset; at the weekly limit, or when no reading named the reset, it waits for **Resume now**.

**Plan mode.** Codex chats have the same modes and the same plan-mode limits as OpenAI API chats (see [Modes](#openai-api)): every command runs inside Codex's read-only sandbox and under OAR's command list, git reads start no program a repository's config names, and on Windows, and on a host where Codex's sandbox self-test has failed or has not passed yet, plan mode declines every command Codex asks about; the other modes work there as usual when you pick them.

**Switching to the API key.** A Codex chat can move to your OpenAI API key and back with the **Billing** toggle (`ChatGPT plan | API key`) in the composer's **⚙** settings; see [Switching a chat's billing](#openai-api) under OpenAI API. Turns on the plan stay without cost; turns on the key are billed per call.

**Tools.** In Settings → **Tools** the **Codex** column switches shell commands, file edits, web search and sub-agents, as the OpenAI API column does.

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
- Claude Code's WebSearch runs on DeepSeek's Search API: DeepSeek billed each search from 2026-10-31 and stopped billing the searches the model triggers on 2026-11-18 (04:00 UTC). The DeepSeek card still counts them and prices only the ones in between. WebFetch does not: Claude Code fetches the page itself from the relay host and has the helper model (DeepSeek Flash) summarise it. That costs Flash tokens, booked like any other turn's, and no fetch request.

The **Advanced** section of the tab takes another base URL, for a proxy for example. It must be `https:`, or `http:` on the same machine. The key is sent to that address and nowhere else.

Like Claude chats, DeepSeek turns are not included in the Copilot usage line. The Claude plan limits and the usage-limit pause do not apply to them either.

## Antigravity (Google AI plan)

An Antigravity chat on your own Google AI plan (Plus, Pro or Ultra), through Google's `agy` CLI on the relay host. agy runs its own agent loop and its own tools; OAR starts it, sends it your messages over ACP (`agy acp`), answers its permission requests and shows its answers, as with Grok. It sits in **⚙️ Settings → Providers → Gemini**, in the section **Antigravity (agy)**, above the **API key** section, which is the separate **Gemini API** provider (Claude Code on a Gemini API key). New Chat lists the two side by side: **Antigravity (Google AI plan)** and **Gemini API**.

**Install agy yourself.** OAR does not ship, download or install agy, and the panel has no **Install** button. While agy is missing, the section links Google's [install page](https://antigravity.google/docs/install.md) and the official [releases page](https://github.com/google-antigravity/antigravity-cli/releases), and shows Google's command for the relay host's system, exactly as Google writes it:

- macOS and Linux: `curl -fsSL https://antigravity.google/cli/install.sh | bash`
- Windows (PowerShell): `irm https://antigravity.google/cli/install.ps1 | iex`

Install agy only from those two places: fake installers have carried malware. Install it as the user the relay runs as. See [install.md](install.md#antigravity-google-ai-plan-agy) for the versions OAR takes and how it finds and checks agy.

**Switch it on and sign in.**

1. Turn on **Enable Antigravity (Google AI plan) for New Chat**. The line under it says whether agy was found and verified (`agy 1.6.4 found at … and verified.`), or why not.
2. Press **Sign in with Google**. The relay starts agy's sign-in (`agy acp --login --disable-telemetry`) and shows **Open Google sign-in**, a link to `accounts.google.com`; any other link agy prints is not shown.
3. Open the link on any device (a phone works), sign in with the Google account of your plan, and copy the code Google's page shows, or the whole address the browser landed on.
4. Paste it into **Code or landing address** and press **Send code**. The code goes to agy once; a second **Send code** is refused (*the code was already sent*). An address without a code is refused before it is sent, and the sign-in keeps waiting.
5. When agy has finished and a fresh check says signed in, the line reads *Signed in to Google. agy keeps the login in its own store on the relay host; OAR never reads it.*

The sign-in waits up to 10 minutes for the code, also when you close the page: reopening Settings shows the same link. After an error, **Get a new link** starts a new sign-in; the old one cannot be resumed (Google ties the code to the process that made the link). **Cancel** ends it. **Check sign-in** asks agy again (the answer is otherwise kept for 5 minutes), and **Sign out** signs agy out over ACP. There is no account name in the panel: OAR does not read who is signed in. A turn that agy answers as signed out ends with a note and a **Gemini settings** button, and the panel shows **Sign in with Google** again.

**What OAR never does.** These limits come from Google's Antigravity terms for tools that drive agy, and OAR keeps them:

- `agy` stays unmodified, and OAR spawns it. No gateway or base-URL redirect, no use as a raw completion endpoint for OAR's own loop; agy runs its own agent loop.
- OAuth tokens are never read or used outside agy (OAR never opens agy's token file or keyring entry, never copies HOME between machines).
- One owner and one login per relay; no pooling or sharing across users.
- OAR does not bundle or redistribute the agy binary. The user installs it; OAR finds it, checks its version against an allow-list, and runs a read-only pinned copy if possible.

In practice: agy keeps its sign-in, settings and conversations in a private folder of the relay (`gemini-plan/home` in the relay's data folder, readable by the relay's user only), passed to agy with `--gemini-dir`, or in the system keyring where there is one. OAR creates that folder and never opens anything in it; backups and state moves leave it out, so OAR on another machine needs a new sign-in. agy's own tools keep your real home folder. agy is started with an environment built from an allow-list: no `GEMINI_*`, `GOOGLE_*`, `AGY_*`, `CLOUDSDK_*` or `OAR_*` variable reaches it, so no API key, application default credentials, gateway or base URL can take over; your proxy and CA variables pass through. `AGY_CLI_DISABLE_AUTO_UPDATE=true` is always set, and OAR never runs `agy update`.

**Telemetry.** Every agy chat, sign-in and sign-in check runs with `--disable-telemetry`. OAR never runs `agy models`, and runs `agy usage`, which has no such switch, only when you click **Check quota now** on the usage card (see Usage below). Google's terms let some third-party models run in agy only with telemetry on (they name Anthropic's Fable models as an example), so OAR leaves models of the Fable family out of the list and refuses them: *The model … needs agy's telemetry on, and OAR always runs agy with telemetry off. Pick another model.* (`relay.gemini-plan-model-needs-telemetry`).

**Models and effort.** The models are the ones agy lists for your account after sign-in; nothing is built in. agy's model ids carry the effort (`<model>-low` … `-xhigh`): New Chat shows the base model with the efforts agy offers for it, `high` when none is chosen. **🤗 Select Models → Antigravity (Google AI plan)** chooses which of agy's models New Chat offers (all until you save a choice); **Refresh** there runs the sign-in check, which reads agy's list again. A model or effort change between turns is sent to agy; if agy does not take it, the chat says so and keeps its model (*agy did not take the model change in this chat; it applies to new chats.*).

**What works.**

- Live reply streaming with thoughts and tool activity, and the context meter from agy's own figures. Each turn's tokens are booked for the chat.
- **Mid-turn steering**: a message sent during a turn goes into it.
- **Stop**: OAR answers any open permission request as cancelled, then cancels the turn; if agy has not stopped 15 seconds later, OAR ends the process, and the next message starts it again on the same conversation.
- Session continuity: after a worker or relay restart, agy loads the stored conversation (OAR does not repeat its replay in the transcript). When agy cannot load it, the chat notes that *the Gemini session could not be resumed; the agent starts without its earlier context*, and goes on in a new agy session. The first turn after a load has no prompt cache.
- The four relay modes: **plan** puts agy in its plan mode and refuses commands and edits, and a reply that holds a plan becomes a **Plan ready** board; **ask** adds the same mode note as in a Grok chat; **agent** and **autopilot** allow what the session's tools allow (agy's own `auto` mode is not used).
- `/compact` is sent to agy when agy offers the command; otherwise the chat says that nothing was compacted (agy compacts on its own when the context fills). There is no compaction slider for this provider.
- `relay_tool` and `preview` from OAR's MCP server. One `relay_tool` call waits at most 150 seconds (agy ends an MCP call after 180): a longer wait answers `running`, and the agent calls `wait` again.
- Permissions: agy asks before each tool, and OAR answers from the session's tool selection without asking you, always for that one call. agy's commands count as **shell**, its edits, deletes and moves as **edit files**, reading and searching as **read files**, fetching and browser tools as **web**.
- Paired relays and their agents may use the provider like any other, under the same pairing rules.

**Known gaps** (checked on a live relay before they are lifted):

- Attachments, images included, reach agy as file paths in the message text, not as images.
- A tool agy reports as kind `other`, and an MCP tool that is not OAR's, is refused.
- A command agy runs in the background is agy's own: OAR's task panel does not show it and **Stop** does not reach it. When agy reports back by itself after the turn, the report appears as a reply of its own.
- No question cards: ACP has no ask-user call.

**Usage.** Each turn's tokens are booked for the chat; the plan is billed flat, so nothing is charged. The **Antigravity** tab in **Check Usage** shows them for today, this month and all time, with charts by day, and, when Check Usage was opened from a Gemini chat, that chat's context fill. The charts show what the turns would cost at Gemini API prices, marked "estimate, unconfirmed" and not charged, the same way the Claude subscription tabs show theirs, with **Tokens** mode as before (see [Usage and context](web-ui.md#usage-and-context)). A model without a price is named with its tokens, never guessed. Turns since 2026-12-26 are priced once when the relay starts. On a project's page the figure counts as an estimate, with a note. agy reports no quota over ACP, so the card has no percent meter; it says *Quota left is not reported over ACP; Plus has a weekly limit.*

- **Check quota now** runs `agy usage --json` once on the relay host, only when you click it; nothing polls. That call sends Google telemetry, and agy has no switch to turn it off (the line beside the button says so). The card then shows each quota bucket's share left (or, for a count-based bucket, the count left), its reset time and when it was checked, until the next click.
- When a turn fails with what looks like the plan limit (a 429, `RESOURCE_EXHAUSTED`, "quota"), the chat pauses with *⏸ Antigravity limit reached?* and waits for **Resume now** (or **Cancel**). If the last quota check showed a reset time, the note names it.

## Gemini API

Claude Code on Google's Gemini models, billed to a Gemini API key from [Google AI Studio](https://aistudio.google.com). The agent is Claude Code, the build bundled with the Claude Agent SDK, with Claude Code's tools on the relay host; a bridge in the chat's worker turns its requests into Gemini API calls. This is a provider of its own, apart from [Antigravity (Google AI plan)](#antigravity-google-ai-plan), which runs Google's agy on your plan.

**The key.** Paste it in **⚙️ Settings → Providers → Gemini**, section **API key**, field **Gemini API key**, and turn on **Enable Gemini API for New Chat** (it stays off until you do, and cannot be switched on without a key). Only a key of AI Studio's shape (`AIza…`) is taken: another vendor's key or a Google OAuth token is refused before it is saved or sent (*That is not an API key for Gemini …*). The key is stored in the relay database, shown back only as saved, and is the only one OAR uses: `GEMINI_*` and `GOOGLE_*` variables in the relay's environment reach no chat. **Test key** tries the saved key against Google's model list, **Remove key** deletes it and switches the provider off. A new key stops the running Gemini API workers, so their next turn uses it.

**Base URL (optional).** Default `https://generativelanguage.googleapis.com`. It must be `https:`, or `http:` on the same machine, without a user name or password. The key is sent to that address and nowhere else; a redirect from it is not followed.

**SDKs.** The relay downloads the Claude Agent SDK and Google's Gen AI SDK (`@google/genai`, pinned) when you set the provider up or at its first chat (see [Agent SDKs](install.md#agent-sdks)); the section has a row for each.

**Models.** Saving a key asks Google which models it may use (`GET /v1beta/models`), and so does **Refresh models**; only Gemini chat models are kept (not image, speech, live, embedding or agent-only ones). A new key or base URL drops the stored list. Until a list is stored, OAR offers its own table of Gemini models (`shared/gemini-api-models.mjs`, read 2026-12-26): Gemini Helium (the default), Gemini 4 Hydrogen, Neon and Carbon, Gemini 3.8 and 3.6 Flash, 3.5 and 3.1 Flash-Lite, 3.1 Pro Preview and 3 Flash Preview. The effort is the model's thinking level: `low`, `medium`, `high` and `xhigh` where the model has them (`max` asks for its highest). Every model in the table has a 1,048,576-token window and takes images. **🤗 Select Models → Gemini API** chooses which of the models New Chat and the composer offer (all until you save a choice).

**Cost levers** (in the same section; **Reset to defaults** puts them back):

- **Sub-agents run on**: the cheapest model (Gemini 3.5 Flash-Lite, the default) or the session's model.
- **Built-in Explore and Plan agents**: off by default (they fan out and cost most).
- **Short system prompt**: off by default.
- **Offer the relay tool**, **Offer the preview tool**: on by default; a session's own tool selection can still turn them off, never on.
- **Compact at (tokens)**: 250,000 by default; a session's own window above it is lowered to it.

**What works.** A Gemini API chat runs on the Claude worker, so it has what a Claude chat has: Claude Code's tools on the relay host, the relay modes, question cards, sub-agents, mid-turn steering, **Stop**, background tasks and session continuity. The model's reasoning (Gemini's thought signatures) is carried across turns. Claude Code's web search runs as Google Search. Each model call is priced from OAR's dated table of Google's paid-tier prices, and the turn's estimated cost goes into a **Gemini** card in **Check Usage** with today's and this month's estimate and a **Gemini billing** link to [AI Studio's usage page](https://aistudio.google.com/usage), where Google's own figures are.

**What stays on the relay host.** The key stays in the worker: it is taken out of the worker's environment before Claude Code starts, and Claude Code gets only the bridge's local address and a per-worker token. Claude Code and its shells never see the key, but a process the agent starts can call the local bridge, and so spend on the key, while the worker runs. Claude Code in these chats keeps its state in `gemini-claude` in the relay's data folder, not in your `~/.claude`. Everything the agent reads and writes as part of a turn goes to Google.

**Known gaps.**

- A model Google lists that OAR's table does not know runs without a thinking level and without image input.
- Gemini's `minimal` thinking level has no Claude Code effort and is never sent.
- Claude Code's other server tools (besides web search) are left out, and token counting is Claude Code's estimate (the bridge offers no `count_tokens`).

## Qwen Image

Qwen Image chats make and edit images with Alibaba Cloud Model Studio's `qwen-image-3.5`, billed to your own Model Studio API key. Like an OpenAI Image chat, every reply is an image; a text-only question gets the note `This is a Qwen Image chat; it only makes images. Send what the image should show.` The relay calls Model Studio itself. The chat's worker is an image-only worker that loads no agent SDK, so no Copilot CLI, Claude Code or other CLI is needed on the relay host, and the worker never sees the key.

**Setting it up.** In the Model Studio console, pick the region you want to use, create an API key there and note the id of the workspace it belongs to. The key, the workspace and the model must come from the same region: Model Studio sends each workspace's calls to its own host, `https://{workspace id}.{region}.maas.aliyuncs.com`. Then, in **⚙️ Settings → Providers → Qwen Image**:

1. Paste the key into **Model Studio API key** (for example `sk-0000example`) and the workspace id into **Workspace id** (for example `ws-example0001`).
2. Pick the **Region** (default **Singapore**, `ap-southeast-1`) and the **Scope** your account bills under (Singapore offers **International**, the default, and **Global**; US (Virginia), Hong Kong, Germany (Frankfurt) and Japan (Tokyo) run under Global; China (Beijing) under the China Elastic Zone). The scope only picks the price table OAR estimates with: Model Studio does not document which scope a Singapore key bills, so check it against your first bill. Frankfurt runs under the Global scope; it is not an EU-only option.
3. Press **Save**, then switch **Enable Qwen Image** on. **Test key** asks Model Studio for a task that cannot exist; that costs nothing. A key it refuses reads `InvalidApiKey`; no answer at all usually means a wrong workspace id or region. Whether this check tells every bad key from a good one is not documented by Alibaba yet, so the first real image is the sure test.

The key is kept in the relay database (`app_settings`), like the other provider keys, and is never sent to browsers, agents or workers; the settings only say whether one is saved. **Remove key** deletes it and switches Qwen Image off. With Qwen Image on, **New Chat** offers **Qwen Image** with its model; a relay where Qwen Image is the only provider that is on is not "setup required".

**Prompt rewriting.** Model Studio can rewrite a prompt before it makes the image. OAR sends `prompt_extend: true` with `prompt_extend_mode: "direct"` by default; **Prompt rewriting: agent** in the composer, or `prompt_extend_mode: "agent"` from an agent, asks for Alibaba's agentic rewriting instead, which is slower. Whether agent mode searches the web is not stated on Alibaba's own pages.

**Edits.** **Edit this image** under a result sends it back as the base of the next turn, with `consistent_edit: true`, so the model keeps what you did not ask to change. A transparent background is `force_rgba`, which Model Studio does not combine with consistent edit: when an edit asks for transparency, consistent edit is left out and the reply says so (`Transparency asked: consistent edit is off for this turn.`). The result is always PNG.

**What a turn takes.** In the composer's **⚙** settings a Qwen chat has **Image size**, **Count**, **Background** (Auto, Transparent) and **Prompt rewriting**; there is no **Quality** and no **Format**.

| | qwen-image-3.5 |
|---|---|
| Size | `auto` (Model Studio picks), the listed sizes (1024×1024, 1536×1024, 1024×1536, 2048×2048, 2688×1536, 1536×2688) or any W×H from 512×512 to 2048×2048 pixels of area, aspect between 1:8 and 8:1 |
| Images per turn | 1 to 4 (Model Studio allows 6) |
| Input images | up to 10 per turn, the edit's base first; JPEG, PNG, BMP, TIFF, WebP or GIF (its first frame), each at most 10 MB, each side at most 8,000 pixels, the long side at most 10 times the short |
| Background | auto, or transparent (`force_rgba`) |
| Seed | an integer from 0 to 2,147,483,647 (agents only) |

A size that is not valid for Qwen (one kept from an OpenAI chat, say) goes out as `auto`, as in an OpenAI Image chat; an agent that names one is refused. Quality and a format other than PNG are refused for an agent, and a preset's fields Qwen does not take are left out, with a note in the reply.

**How a turn runs.** The relay uses Model Studio's asynchronous task API: it creates the task, polls it every 3 s for the first 30 s and every 10 s after that, and downloads the result as soon as the task has succeeded (Model Studio keeps result links for 24 hours). The whole wait is limited by `qwenImageTaskTimeoutMs` in [config.json](configuration.md) (600000, ten minutes). The task id is stored with the turn, so a relay that restarts while a task runs goes on polling it instead of sending a second one. A rate limit (HTTP 429, or a `Throttling` error) before a task exists is tried once more after 2 s; Model Studio says such requests are not billed and the limit usually clears within a minute, so a second refusal ends the turn with `Qwen Image is rate limited (…); nothing was billed for it; retry in a minute.` A moderation refusal (`DataInspectionFailed`) ends the turn with a note and nothing billed; a key Model Studio refuses points to the settings. A task that fails, is cancelled or is unknown is not billed. A task still running when the wait ends is booked at its estimate, as an OpenAI request that timed out.

**What it costs, and the daily cap.** Model Studio bills each input image and each image it made; failed requests are free. OAR books every turn from the usage Model Studio reports (`output_image_count`, `output_image_type`, `input_image_count`), at these prices for qwen-image-3.5 (USD per image, from Alibaba Cloud's [Model Studio pricing page](https://www.alibabacloud.com/help/en/model-studio/model-pricing), read 2026-12-31):

| Region | Scope | Input image | Output, 1K | Output, 2K |
|---|---|---|---|---|
| Singapore | International | 0.008 | 0.012 | 0.024 |
| Singapore | Global | 0.007067 | 0.011307 | 0.022613 |
| China (Beijing) | China Elastic Zone | 0.007067 | 0.011307 | 0.022613 |
| Hong Kong, Frankfurt, Virginia, Tokyo | Global | 0.007067 | 0.011307 | 0.022613 |

An output of up to 2,250,000 pixels is 1K, a larger one 2K; an input image costs the same in either. Every edit sends its base image back, so a 1K edit in Singapore International costs USD 0.020 (0.012 + 0.008). The page lists the prices without discounts. New Singapore accounts get a free quota of 10 images (inputs and outputs together) for 90 days; OAR does not track it and books those images at the full price. A turn whose size is `auto` or unknown is estimated at the 2K price until Model Studio reports what it made.

Qwen Image has its own daily cap, **USD 5** unless you change it in **Daily Qwen image cap (USD)** under **⚙️ Settings → Providers → Qwen Image**. It works as the OpenAI image cap does (see [OpenAI (BYOK) and OpenAI Image](#openai-byok-and-openai-image)), with its own **Allow for today**: Qwen spend never stops an OpenAI image turn, nor the other way round. At the cap a new message to a Qwen chat is refused before it is queued (`QWEN_IMAGE_DAILY_CAP_REACHED`). **Check Usage** shows a **Qwen images** line on the same image card as OpenAI's.

**Limits.** Model Studio allows 60 task submissions a minute and 10 tasks at a time for qwen-image-3.5, counted for the whole Alibaba Cloud account (every workspace and key of it together, and anything else on the account). OAR does not queue behind those limits: a turn refused twice ends with the note above.

**What goes to Alibaba.** The prompt and every input image of a turn (the edit's base included) go to the workspace's host as part of the request. Result links and task data are kept by Model Studio for 24 hours; how long it keeps input images is not stated. What the Global scope means for where a request is processed is not stated on Alibaba's pages either, which is why the settings say no more about Frankfurt than the sentence above.

Agents start and drive Qwen Image sessions through `relay_tool` with provider `qwen` (`prompt_extend_mode`, `seed` and up to 10 `images`); a paired relay older than 0.9.53-RC3 refuses them with a note naming that version (see [Agents working together](agents-together.md#images-in-prompts-and-replies)). Pipeline image steps stay OpenAI-only for now.

## Tool selection per provider

A session's tool selection (Settings → **Tools**, and the **🧰 Tools** tab of a session) applies to Copilot, Cursor, Grok, OpenAI API (Codex engine) and Antigravity (Google AI plan) sessions as well as to Claude ones ([OpenAI API](#openai-api) says what it switches there). **Copilot**: `relay_tool` is left out of the session's tools when it is off, and the built-in tools of a kind that is off (shell, edit files, read files, web, sub-agents, skills) are excluded from the session, so the model is not offered them. A request for one that still comes (a custom sub-agent keeps the tools its own definition names) is refused. Copilot has no `preview` tool; with `preview` off its instructions leave the preview section out, and the relay refuses the localhost preview API for that session. **Cursor**: `relay_tool` and `preview` are left out of the agent's tools, and Cursor's own tools of a kind that is off are taken out of the agent's toolset (Cursor has no skills tool; its image generation counts as edit files, since it writes the picture into the workspace). Cursor sub-agents keep their own tools unless sub-agents are off too. **Grok**: OAR's MCP server lists only the tools that are on, and with both off Grok gets no OAR server; Grok's own tools cannot be switched. Those built-in kinds show **—** in Settings → Tools and are greyed out in the session's tab. A change applies from the session's next turn: Copilot resumes its session with the new tools, Cursor makes a new agent handle on the same agent, and Grok restarts its CLI and loads the same session, so the conversation keeps its history. **Antigravity (Google AI plan)**: OAR's MCP server lists only the OAR tools that are on, and agy's own tools are answered by kind when agy asks: a call of a kind that is off (shell, edit files, read files, web) is refused. agy has no sub-agents or skills to switch. A change to `relay_tool` or `preview` restarts agy before the next turn, and it loads the same session.

**MCP servers** (Settings → **MCP servers**) reach a session through the relay's MCP gateway on a loopback port: the session's CLI gets the gateway's address and a token bound to that session, never the server's own credential, which stays a relay secret the gateway adds. A server is off for every session until you switch it on in Settings → **Tools** (a row per enabled server, Global and per provider) or in a session's **🧰 Tools** tab, group **MCP servers**. Claude, Claude API, DeepSeek, the OpenAI and Gemini API sessions, Antigravity (Google AI plan) and Grok are wired; other providers show the server greyed out. agy and Grok start a small local forwarder per server (`oar-mcp-bridge`). It gets its own token for that one server by a one-time code its worker leaves in a private file just before the CLI starts, and renews it at the gateway before it runs out, even within a long turn: no credential goes into the CLI's MCP config, and the forwarder never reads the relay's secrets ([how](security.md#the-mcp-forwarder-of-agy-and-grok)). The gateway still checks the session, the server and the session's tools on every call. After the session is archived, the server switched off, or the relay restarted, a forwarder renews no more; the CLI's next start brings it a new code. Switching one on applies from the next turn (the CLI restarts idle and resumes the same session); switching it off acts at once, at the gateway. The session's gateway token lasts at least 12 hours from the start of a turn, unless the session's CLI is still busy with background work (agents or shells) when the turn starts: that turn keeps the older token, which may run out sooner or have run out already, and a later turn renews it. In the other wired sessions, a turn that outlives its token (no turn ceiling set, or a long wait on a question) keeps running, but from then on each of its calls to a registered MCP server fails: the gateway answers 401 with "A valid gateway token is needed. If it has expired, the session's next turn renews it.", and the transcript shows the tool call as failed (the CLI may word it as the server needing authentication). The session's next turn restarts its CLI with a fresh token and the servers work again; nothing needs to be switched off or on. A server that is down answers its tool calls with an error and does not stop the session from starting. Every text a server returns reaches the agent fenced as untrusted data. A server of your own in the host's `.mcp.json` with the same name as a registered one clashes with it. [MCP servers](mcp-servers.md) covers registering a server: its transports, testing and accepting its tools, local commands and npm packages.

With **Agents may manage MCP servers** on (Settings → **MCP servers**), this relay's sessions can add, test, accept, switch on, edit and delete servers through relay_tool; each change shows in your Inbox. Local (stdio) servers need **Agents may add local (stdio) servers** as well. See [Agents managing MCP servers](security.md#agents-managing-mcp-servers).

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
- **Gemini API** models are discovered from Google's model list with the key when it is saved or on **Refresh models**; until a list is stored, OAR's own table is offered.
- **Antigravity (Google AI plan)** models are the ones agy lists after sign-in, read by the sign-in check and by each chat's agy session. Models that need agy's telemetry on are left out.

**A new chat always names its model.** New Chat sends the model it shows; `POST /api/conversation/bootstrap` without a `model` (and a first `/api/message` that creates the chat) is refused with 400 `MODEL_REQUIRED` and the models on offer in `supportedModels`, for every provider. A message to an existing chat without a model keeps that chat's own model; an old chat that has none is refused with "Choose a model in ⚙" (409 `CONVERSATION_MODEL_REQUIRED`) and never given another model, and a turn of such a chat queued another way (a schedule, a relay event, a plan card) fails with the same note (`relay.model-required`). No provider has a default model: the provider tabs have no default-model field, and discovery lists only what the provider reports.

On upgrade, once, each live chat that had no model of its own keeps its provider's former default as its own model (migration 0056): the default its provider tab last saved, or, when it saved none or one that is not a valid model id, the built-in default the tab fell back to (Claude `claude-sonnet-5`, Claude Cloud `claude-sonnet-5-5`, Cursor `composer-2.5`, DeepSeek `deepseek-flash`, Grok `grok-4.5`, OpenAI `gpt-4o`; Claude API the model it worked out from its own and Claude's models). Archived chats and Copilot chats are left as they are; the relay log names how many of each provider it stamped and left. A Copilot chat left so takes the model the composer shows on its next send from the web UI; another send that names no model gets "Choose a model in ⚙", save that one through the message route runs on the model the chat's last message named, when there is one.

Use **🤗 Select Models** to choose which variants show up in the composer, then **💾 Save enabled models**; **Refresh** reruns discovery for every enabled runtime. The modal has one tab per runtime — **Copilot**, **OpenAI**, **Claude SDK**, **Claude API**, **Cursor SDK**, **Grok**, **DeepSeek**, **Antigravity (Google AI plan)**, **Gemini API**, **OpenAI API (Claude Code engine)** and **OpenAI API (Codex engine)** — and each tab lists only the models that runtime serves; there is no cross-runtime switching inside a conversation. A tab is greyed out while its provider is off. On the last four tabs every model is on until you save a choice, and a model the provider stops listing drops out of the choice; they have no "New" tags or **Turn new models on automatically** switch. **OpenAI API (Claude Code engine)** is the list of Claude Code engine chats and **OpenAI API (Codex engine)** that of OpenAI API chats: both run the models of the one OpenAI key, each with its own choice. Claude Cloud has no tab there.
