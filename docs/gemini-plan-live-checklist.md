# Antigravity (Google AI plan): live checklist

What only a signed-in `agy` can show. Unit tests run on fakes (`tests/fixtures/fake-agy-*.mjs`);
this list runs on a real test relay, once for the first build and again for every agy version
before it goes on the allow-list (see [DEVELOPING.md](../DEVELOPING.md#antigravity-google-ai-plan-workers)).
Record each result in the table at the end: pass, fail with what was seen, or not run with the
reason.

## Rules for the run

- **The owner signs in, through the product.** The sign-in is done by the relay's owner in
  **⚙️ Settings → Providers → Gemini → Antigravity (agy)** → **Sign in with Google**, on the
  test relay, from a phone. Never through a terminal, a preview page or a script. Whoever runs the
  checks does not sign in, does not handle the code and does not touch the Google account.
- **No token is read.** Nobody opens agy's token file, its keyring entry or anything in
  `gemini-plan/home/` of the relay's data folder, not even to check that it exists. Logs and
  probes record names and counts, never values.
- **agy stays unmodified** and is the allow-listed build for that platform: Settings shows
  `agy <version> found at … and verified.` before the run starts.
- **Live turns cost the plan's quota** (Plus has a weekly limit). Keep prompts short and count
  them.
- **The CPU.** agy 1.6.4 for Linux x64 needs PCLMUL, POPCNT, SSSE3 and CMPXCHG16B among others.
  A relay on an older x86-64 processor cannot run the checklist: Settings and turns refuse with
  `gemini-plan.cpu_unsupported`.
- Results that change code (a constant to flip, a list to fill) go into a change of their own,
  with a test, after the run.

## 1. Sign-in (Linux test relay)

1. Settings shows the agy line *found … and verified*, and *Not signed in*.
2. The owner signs in from a phone: **Sign in with Google**, **Open Google sign-in**, sign in,
   copy the code (or the landing address), paste it, **Send code**. The section reaches
   *Signed in to Google …*.
3. Check the guards on the way, where they come up naturally: a second **Send code** is refused
   (*the code was already sent*); a landing address without `?code=` is refused with guidance and
   the sign-in keeps waiting; the page reopened while waiting shows the same link.
4. Note whether the token went to a keyring or a file (from agy's own output or behaviour, never
   by opening anything).
5. **Server-side version refusal.** Note the text if Google refuses the build at sign-in or at a
   turn (an auth or version error naming the client).

## 2. Turns

1. **Plain turn**: a short prompt; the reply streams, the context meter fills, tokens are booked.
2. **Steer during a tool, repeated**: start a turn that runs a command for a while, send a second
   message during the command, then a third. Each steer lands in the running turn; the turn ends
   once, with all text; no message is lost or doubled.
3. **Cancel during a tool**: **Stop** while a command runs. The turn ends as stopped within
   15 seconds; the next message works.
4. **Cancel during a permission**: **Stop** while agy waits for a permission answer. agy does not
   hang; the next message works.
5. **Resume after a worker kill**: end the chat's worker, send a message. agy loads the session;
   the transcript shows no replayed rows and no doubled tokens; the agent remembers the chat.
6. **Resume after a relay restart**: the same across a relay restart, once idle and once during a
   turn (the interrupted message comes back as interrupted; the next one loads the session).
7. **Plan mode**: in **plan**, ask for a file edit and a command. Both are refused; a plan reply
   becomes a **Plan ready** board.
8. **Model and effort switch**: switch the base model and then the effort between turns. Record
   which call agy accepts (`session/set_model` or `session/set_config_option`) and whether frames
   come outside a turn after it. On no switch, the chat shows the "applies to new chats" note.
9. **One image**: attach one image. Today it goes as a file path. Record whether agy reads it and
   whether `promptCapabilities.image` is true. If agy takes ACP image blocks, flip
   `GEMINI_PLAN_ACCEPTS_IMAGES` (`server/gemini-plan-worker/gemini-plan-tools.mjs`) in a change of
   its own and send the image again.
10. **Background-command wake**: ask agy to start a command in the background that ends after
    about a minute, and let the turn end. Record whether agy reports back by itself with no turn
    running (it should appear as a reply of its own), or only on the next message.
11. **/compact**: send `/compact`. Record whether agy lists `compact` and what the context meter
    shows after.
12. **Two sessions at once**: two Gemini chats run turns at the same time on the one sign-in.
    Both finish; neither signs the other out.
13. **Sign-out while a turn runs** (last, it ends the sign-in): **Sign out** during a turn in a
    second chat; that turn fails with `relay.gemini-plan-authentication-required` and the
    **Gemini settings** button. The owner signs in again for the rest.

## 3. Relay tools and permissions

1. **Every `relay_tool` action once**, short and long waits: a `wait` over 150 seconds answers
   `running` and the agent calls `wait` again; nothing ends at agy's 180-second MCP limit.
2. **Tool listed on the first turn**: `relay_tool` is offered on a new chat's first prompt (OAR
   names its server in `_meta.antigravity.eagerMcpServers`). If not, record it.
3. **MCP environment**: with a stub MCP server that logs variable **names only**, record which of
   the entry's variables agy passes to the MCP child. If agy drops them, `relay_tool` and
   `preview` must fail visibly, not silently; record numbers.
4. **Tool kinds**: record the ACP `kind` and name agy sends for OAR's MCP tools (expected `other`
   or none; a built-in kind is refused by OAR), for each built-in tool, and whether the MCP name
   comes only in the title (then OAR refuses the call). Tools agy reports as `other` that need no
   key go into `GEMINI_PLAN_KNOWN_OTHER_TOOLS`
   (`server/gemini-plan-worker/gemini-plan-permissions.mjs`).
5. **Every tool asks**: confirm agy sends `session/request_permission` before every tool, built-in
   and MCP. A tool that runs without asking is a finding to stop on.
6. **step_result**: from a pipeline step on a Gemini session, `step_result` with and without a
   `tools: decision` policy. A step-only session uses the step token only and refuses every other
   action and tool.
7. **Session tools**: switch off shell for the session; agy's next command is refused.
8. **OAR-hosted terminals (probe once)**: one prompt with `clientCapabilities.terminal: true` on a
   scratch build of the worker. Record whether agy then uses `terminal/*` instead of its own
   command runner. Not shipped from this run.

## 4. Models and telemetry

1. Compare the signed-in model list with the telemetry-model rule (`geminiPlanModelNeedsTelemetry`
   in `shared/gemini-plan.mjs`, the Fable family by name). Every model Google's terms say needs
   telemetry must be refused (`relay.gemini-plan-model-needs-telemetry`); extend the rule if the
   list holds more.
2. **Telemetry hosts (human-run, outside the product)**: one signed-in turn of the allow-listed
   build behind a scratch logging proxy (`HTTPS_PROXY` in a scratch relay environment), with
   `--disable-telemetry` as OAR passes it. Record every host agy contacts. A telemetry host is a
   finding to stop on.
3. **State location**: record whether `--gemini-dir` keeps all of agy's state (sign-in, config,
   conversations) in the private home and nothing appears in the real home's agy folders (by
   listing folder names in the real home, never by reading the private home).

## 5. Usage

1. Open **Check Usage** from a Gemini chat → the **Antigravity** tab: the token figures and
   charts of the turns above, and that chat's context fill (it shows only when Check Usage is
   opened from a Gemini chat), with no percent meter and the note *Quota left is not reported
   over ACP; Plus has a weekly limit.*
2. Beside **Check quota now** a line says that the call sends Google telemetry (on a phone too); on a desktop, its tooltip says so as well.
3. Click it once: the card shows the bucket rows with share left, reset time and a new check time.
4. Refresh the page and switch tabs: after that the check time is unchanged.
5. Run into the limit: the turn ends with the *⏸ Antigravity limit reached?* note and the chat
   waits. **Resume now** sends the held follow-up. If the limit is not reached, record not run
   (the pause is covered by the tests' `prompt-quota` scenario).
6. **Open:** check that `agy usage` (it runs with OAR's private home as HOME and no `--gemini-dir`)
   sees the sign-in made with `--gemini-dir`. If it does not, record it as a finding.
7. **Open:** `server/gemini-plan/agy-usage-check.mjs` parses the `agy usage --json` shape seen in
   agy 1.5.24, while the listed build is 1.6.4. Confirm that the bucket rows fill on the listed
   version, and record the outcome.
8. **Open:** confirm what agy's token fields hold on one signed-in turn. The estimate at Gemini
   API prices reads `inputTokens` as fresh input without the cached part, `outputTokens`
   without the thoughts, and adds `cachedReadTokens`, `cachedWriteTokens` and `thoughtTokens`
   apart (their sum is `totalTokens`). Compare one turn's fields with Google's own count of it.
   If they match, drop "unconfirmed" from the label (`GEMINI_PLAN_ESTIMATE_LABEL` in
   `server/services/gemini-plan-cost.mjs`, and the notes that name it); if not, record how they differ.

## 6. Windows test relay

1. agy installed with Google's PowerShell installer as the relay's user
   (`%LOCALAPPDATA%\agy\bin\agy.exe`); Settings shows it verified.
2. The owner signs in through Settings while the relay runs as its service account (a scheduled
   task without an interactive logon). Record whether agy stores the sign-in (Credential Manager
   or its file fallback) and whether it survives a relay restart. If it cannot, record agy's
   message.
3. A plain turn, a steer and a **Stop**.

## Results

| # | Check | Build and platform | Result | Notes |
| - | ----- | ------------------ | ------ | ----- |
| 1.1–1.5 | Sign-in | | | |
| 2.1–2.13 | Turns | | | |
| 3.1–3.8 | Relay tools and permissions | | | |
| 4.1–4.3 | Models and telemetry | | | |
| 5.1–5.8 | Usage | | | |
| 6.1–6.3 | Windows | | | |
