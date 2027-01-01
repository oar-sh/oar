# Changelog

All notable changes to OAR are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow semver.

## [0.9.54] — 2027-01-01

### Added

- **Pair a relay without its token:** `oar url --pair [--json]` prints this relay's address with a single-use relay pairing code (`oarrc1_…`) for **Add a relay** on another relay. The code pairs one relay, within 10 minutes (2 minutes once the pairing starts), only adds a relay not listed yet, and gives it **read** access, raised on its row in Settings → Relays; the log and a push say so. A new code replaces the open one, a relay restart voids it, and wrong codes never lock out your sign-in. The other relay needs OAR 0.9.27 or later. See [Pairing codes](docs/security.md#pairing-codes).
- **A right click on a filter button puts that filter back:** the 🔥 list filter, the project page's and milestones' funnels, the pipelines chips and the Inbox chips; Shift+Delete too. The tooltip says "Right click: reset filter".
- **A new relay token can sign the other browsers out:** Settings → Security → **Generate new relay token** has *Also sign out every other browser*, ticked by default; the new token's dialog says how many were signed out. `POST /api/auth/owner-token/rotate` takes `{ "signOutOthers": true }` and answers `signedOut` (a Bearer call with the token and no session cookie signs every browser out; with a cookie, that cookie's session is kept). `oar setup --new-token --sign-out-browsers` does the same on the relay host.
- **Safety check timeout, told:** a Safety check card that closes with no answer in time (its command or edit denied) leaves a line in the session, "Safety check closed after N min with no answer; the command was denied", and sends watchers of the session a `question_answered` relay event with status `timed_out`. An answer in time, a stopped turn, a card closed early and an ordinary question get neither. Workers now name the reason when they report a timeout (`deadline`, `aborted`, `expired`).
- **Host checklist, heap snapshots switch:** a *Host checklist* in [Security](docs/security.md#host-checklist) covers the home folder, SSH login, backups and heap snapshots, and `oar setup` ends with a pointer to it. `oar status` warns when the data folder or the home folder can be read by others. `"heapSnapshots": false` in `config.json` turns the near-limit heap snapshot off.
- **Pipelines, image steps and script findings:** an image step's `size` and `quality` take placeholders, filled as the step starts; one that reads an untrusted value fails the step with `executor_untrusted`, one that cannot be filled with `executor_placeholder`. A script that fails can write `{"findings": [...]}` to `OAR_STEP_OUTPUTS`; a send-back or retry hands those on (at most 50, 500 characters each, secrets redacted, control characters taken out), and without them the stderr tail as before.
- **Pipelines, a segment's model for one run:** `control_run` with `set_segment` (`segment`, and `model`, `effort` or `delete: true`) sets the model or effort that segment's later steps in the run start on: a retry, a send-back, the fan-out items that start after it. A running step keeps its own. It needs the run grant (the maintainer may not); a fan-out is refused with its item segments named, a `permanent` or `spawned` executor is refused. `read_run` names each step's `model` (`from`: `override`, `step` or `session`) and the run's `overrides`; each change is logged in the run with who made it. The model is checked when a step starts, not when it is set. A paired relay needs OAR 0.9.54. `update_session` on a step's session says that later steps keep the step's pick.
- **Projects:** the settings switch *Only checked evidence from other repositories* (off by default) makes verified and merged need a passing check on external evidence, also for a release close; the owner is exempt.
- **Projects:** *Single slices* show a bar, dropped count and usage.
- **Schedules end by themselves:** an agent's repeating schedule ends after 7 days unless it sets `ends_at`; a day before, the setter is told and can `renew` (one into another session asks first, like `schedule` with `session`; an agent's schedule counts as agent-set in the owner's turn too). It also ends when its session's slice is verified, merged or dropped. No message, no turn; `list_schedules` shows the reason. `list_schedules` takes the start of a session id, and `{"all": true}` lists every schedule once the owner turns on `relay_schedules_list_all`.

### Changed

- **Pipelines, the agent-edit card:** *Show diff* opens History with the change since the switch went off, over every agent save, not only the newest one; `GET /api/pipelines/:id/revisions/:rev` takes `?from=N` for that, and the card's `pipeline` carries `baseRev`. The card's lines name the script revs too ("script room.py rev 1 to rev 2"), a script-only change no longer reads as a pipeline span, it names every pipeline it turns back on while they fit, it shows at most three "stays off" lines and counts the rest, it names every holder of a pipeline, and when the card's own pipeline holds a caller it says to turn that caller on from its page once this card is closed.
- **Pipelines, the step's model wins in a reused session:** a step whose executor names a model or an effort sends them with each of its prompts, also in a `scope: run` session another step made; a model set with `update_session` on that session no longer takes over. A step that names none sends the session's own setting, now its model too (before, only its effort).
- **Pipelines, a paired relay's save can keep "Agents may run":** with *Agent edits keep agents may run* on, a save of the pipeline's text or script from a paired relay now keeps the switch when this relay gives that relay `full` and that relay's owner gave the edit grant (Allow once or for the session). A calling pipeline keeps its switch only with its own setting on; deletes and new pipelines still turn it off.
- **`oar stop` stops the session workers first:** the relay first asks its session workers to stop and gives them their grace period (Settings), so they finish their cleanup, such as booking a stopped turn's usage, before it exits. `oar stop` waits for that. An older relay stops as before.
- **Security, host defaults (Linux and macOS):** `oar setup`, the launcher and the relay start make the data, log and diagnostics folders 0700, a backup makes its folder 0700, and each tightens one that was looser (0775 under a umask of 002), saying so once in the log. The relay's log files (`server.log`, `server-err.log`, the console logs) are opened 0600, and an existing one is chmodded to 0600. Windows is unchanged.
- **Developers:** `pnpm run test:files <files>` runs a subset of test files the way the gate does (the same preloads and reporter), and the gate reporter says FAILED when a test was cancelled, naming the file and the first cancelled test.
- **Translations, one word for one thing:** French says *Mode Jour/Nuit* for the theme switch and *dossier de travail* on Change CWD's title; Japanese writes every progress line as 〜中… and "other" as ほかの; Simplified Chinese counts turns as "{count} 轮"; Traditional Chinese calls the working folder 工作目錄 throughout; Spanish says *Matar la sesión*, *Ver consumo* and *reasoning effort* wherever they appear. English is unchanged.
- **Antigravity:** the provider once shown as *Gemini (Google AI plan)* or *Gemini plan* is now called *Antigravity*, or *Antigravity (Google AI plan)* in full, in New Chat, Settings, Check Usage, its messages and the docs. Its id `gemini-plan`, settings and chats are unchanged.
- **Package size:** the npm package ships `server/public/index.html` with its inline style trimmed of comments, indentation and blank lines (about 87 KB less), done at pack time by `scripts/pack-release.mjs`. The rules, selectors and declarations are the same and in the same order; the repository keeps the commented source.

### Removed

- **Security, worker socket:** the session-worker socket no longer reads a `?token=` in its URL, the fallback for workers started before agent tokens (transitional since 0.9.27). The token goes in the upgrade's `Authorization` header only; a `?token=` alone is refused (401), logged without its value and cut out of the URL. A worker that old reconnects after a restart with its agent token. See [Local-only endpoints](docs/security.md#local-only-endpoints-and-the-oar-command).

### Fixed

- **Projects:** *Single slices* skip milestone funnels; kept funnels out of view reset.
- **Projects:** A grouped milestone counts only its group's slices.
- **Security, schedules:** `GET /api/relay-schedules` answers a session's agent token with only the schedules of its own conversation (set there or firing into it), unless the owner turned list-all on; a token bound to no conversation gets 403, list-all or not. Step tokens and pipeline steps' own calls are held to their own conversation there and in `DELETE /api/relay-schedules/:id`.
- **Pipelines, paused projects:** an agent step of a run mirrored into a paused project no longer starts there. It waits ("project paused: … the step starts when the owner resumes it") on this relay and on a paired one, in a new or a reused session, and is not counted as stalled. While it waits it takes none of the run's `max_steps`; after the resume it starts within a few seconds, once one is free. A turn already running finishes, with its one step_result reminder, and script and gate steps still run. A cancelled or stopped run's finally agent step there is skipped ("finally segment skipped: project … is paused"), so the run ends at once.
- **Projects:** a refused commit check quotes the checkout, escapes `%` in the Windows fetch, and says the same when a queued `verified` is refused.
- A session worker whose tmux socket path would pass the Unix socket limit (107 bytes on Linux, 103 on macOS; the folder is the real path of `TMUX_TMPDIR`, else of `/tmp`, as tmux picks it) no longer fails at `tmux new-session` without a reason. The launch now stops first, and the error names the path, its length and the limit.
- **Projects:** `next_slice` takes the open release groups in release order (the oldest version first, by the key read as a version; keys that are no version after them in their stored order), whatever order the page shows them in. Version compare reads the two release-candidate forms alike: `-RC3` sorts above `-rc.2` and `-RC2` equals `-rc.2` (so the update check takes them as one version), and a release candidate now sorts above a beta in either spelling.
- **Pipelines, untrusted text and script steps** (the 0.9.51 known issue): a script step that reads an untrusted value through a wired input now marks all its outputs untrusted, so a value passed on that way no longer picks a later step's `model`, `effort` or `cwd`. A placeholder in a script's `command`, `program`, `args` or executor `cwd` that reads an untrusted value fails the step with `executor_untrusted` before anything runs; wire the value in as an input instead (the script reads it from `OAR_STEP_INPUTS`). This covers `args` too, so a pipeline that passed untrusted text through a stored script's `args` is now refused.
- **Pipelines, feedback from untrusted text:** the findings or error of a step that read or wrote untrusted text (an agent, check, script or image step, with or without output ports) reach the step it sends the work back to in a fenced block, an image step's prompt included, as untrusted inputs do, so they can't pass as instructions.
- **Pipelines, file inputs:** a run input of file type given as a bare path is refused with the ref form it needs (`{"relay": "this", "path": "..."}`). docs/pipelines.md names that form, and the script step rules under *Untrusted text*.
- **Projects:** `update_slice` `depends_on` refuses a blank entry (`[""]` no longer clears the list; `[]` still does) with a 400 that changes nothing. The list is checked before any part of the call is made, so a refused one (`PROJECT_SLICE_NOT_FOUND`, `PROJECT_DEPENDENCY`) leaves the state, notes and target branch of the same call unmade. It is set before the state, so a `verified` in the same call notes the open dependencies of the new list. No new error code.
- **Qwen Image:** a task's result is downloaded only over HTTPS from an Alibaba Cloud host (`*.aliyuncs.com`, where Model Studio keeps its results), never from another host a result names; a settings save whose update fails after the daily cap was written puts the cap back as it was; the model metadata banner follows the conversation you switch to, so a Qwen Image chat no longer shows the previous chat's banner.
- **Claude, model switch:** when the fresh session's CLI ended just as the message reached it, the new CLI now starts fresh again instead of resuming the old transcript with the carry-over in front. The note that the message runs again now appears only after the relay has taken it back, so a failed row no longer shows it above the failure.
- **Projects:** a released group is frozen to what its release recorded. A slice added later to one of its milestones is in no group until it is put in one, and the group's list, counts and progress stay as they were. Its usage line adds up the recorded slices (shipped and dropped), wherever they are now. On the project page its head reads "3 shipped · 1 dropped", and a shipped slice sent back since shows on a "Since the release" line.
- **Projects:** on the project page, a slice added to a released group's milestone after the release no longer shows inside that group's fold. It shows below the release groups under "Single slices" until it is put in a group. That box stays folded if you fold it, and a milestone left with no slice of its own no longer shows in the fold with a bar that still counts them.
- **Pipelines, carried messages** (the 0.9.51 known issue): a step's new attempt labels what its earlier attempts were told by who said it: `owner` for what the person typed (Telegram included), `agent` for a message an agent sent with its token or from another relay or session, `plan card` for a board card's follow-up. A failed attempt's messages now end where the next attempt starts, so a later step's text in the same session is no longer carried. Messages stored before the update are not relabelled. A message an agent sends directly with its token no longer resets the agents' loop guard (until now it counted as the person writing); a card's follow-up still does. A session history refresh keeps each message's kind and origin.

### Security

- **Agent tokens no longer reach the file routes:** files, file previews, drives, the workspace explorer, git and uploads (`/api/files`, `/api/drives/*`, `/api/repo/*`, `/api/git/*`, `/api/session-root/list`, `POST /api/upload`) are the person's. A session's agent token and the `cli` token get 403 `AUTH_PERSON_REQUIRED` there, reads included: "Agents use their own tools for files; these routes are the person's." A browser session and the relay token keep them, over a tunnel too.
- **Agent tokens work only from the relay's own host:** a session's agent token, the `cli` token and a pipeline step token sent over a tunnel, through a proxy or from another machine get 401 `AUTH_AGENT_TOKEN_REMOTE` ("Agent tokens work only from the relay's own host."), counted toward the lockout like a wrong token and logged once a minute per reason. Session workers always call the relay on `127.0.0.1`, also when the config names a LAN host. Paired relays keep working through a tunnel with their own keys.
- **The sign-in route and the Socket.IO handshake no longer tell a valid agent token from a wrong one:** an agent or step token from another host got 403 `AUTH_PERSON_REQUIRED` there when it was valid and was not counted. Now a valid and a wrong one both get `AUTH_AGENT_TOKEN_REMOTE` (401 on the sign-in route), as at every other route, and both count toward the lockout.
- **HTTP headers:** no `X-Powered-By`; `Strict-Transport-Security: max-age=31536000` over https only (directly or from a trusted proxy); the 401 naming `OAR_AGENT_TOKEN` only for requests from the relay's own host, else `AUTH_REQUIRED`.
- **Qwen image calls with the API key refuse redirects.**
- **Paired owner page: notes name no other relay's session.** A note appended by a paired relay's agent is signed "agent on <relay>" ("agent of a paired relay" without a name), without its session id; the history still keeps the whole writer. On a paired relay's owner page, older signatures of an agent with a relay (`agent <session> on <relay>`) show the relay alone, the viewer's own too.
- **A paired agent's project reads name no third relay's session:** `read_project`, its slice and compact reads and `next_slice` on a paired home show a session of another paired relay (claims, history, live rows, note signatures) as its relay alone, e.g. `claimer: { session: null, relay: "<relay>" }`, and so do refusals (a conflict names "a session on relay …"). The home's own sessions and the caller's stay; what is stored and the home's own reads are unchanged.
- **`session_lineage` answers a paired relay only for a session that has it open, and only a line of that relay's sessions and its own:** a line that reaches a third relay answers unknown, so it cannot be verified there.
- **A session's creator line is kept for the verifier alone:** an agent's verification that waits on the owner no longer stores the line of sessions that created it, and older ones are read without it (`read_project`, history, the Inbox). The conversation list, a conversation's read and the bootstrap answer serve `origin` without its `lineage`, and a project move no longer sends it. The self-verify check still reads the whole line.

## [0.9.53] — 2027-01-01

0.9.53 is 0.9.53-RC5 under its final version number, with no code changes. The RC1 to RC5 sections below list everything since 0.9.52.

## [0.9.53-RC5] — 2027-01-01

### Security

- **A session's agent token could act for another session (0.9.27 or earlier):** write its turns and replies, press Stop, answer cards, end schedules, report cost. Every worker route now checks each session or queue row in header, query and body: another's, or none, gets 403 `AUTH_CONVERSATION_MISMATCH`, one id with two values 400, an unknown turn 404 `unknown_message`, a sub-agent run under another session's run 409. The cli token is unchanged.

RC5 is RC4 plus this fix alone.

## [0.9.53-RC4] — 2027-01-01

### Added

- **Language:** the app in German, Spanish, French, Japanese and Chinese (Simplified and Traditional). **⚙️ Settings → Appearance → Language**, per device, *Automatic (browser)* by default, each language named in its own; a change reloads the app. OAR's own i18n library on the browser's `Intl` (no new dependency): texts keep their English in the code, the UI catalogs ship as one bundle per language (`server/public/app/i18n/dist/`, network-first in the installed app), and `<html lang>` follows the setting before the first paint, with the system's Japanese and Chinese fonts first. Dates, numbers, money and lists follow the language; an English UI reads exactly as before, in any browser locale.
- **Texts the relay sends in the device's language:** the signed-in app tells the relay the locale of the device in use (`POST /api/settings/ui-locale`, person only), and the relay writes its usage cards, push notifications and Telegram cards in it. Bots have a per-bot **Language** select: the last active device's language, or one app language.
- **Developing:** `pnpm run i18n:extract`, `i18n:bundle` and `i18n:check`, a gate test of the catalogs, `tEn()` for tests that pin English, and `pnpm run land` rebuilding the bundles (see DEVELOPING.md, Translations). `errorText(err)` in `api-client.js` shows a relay error by its code where a translation exists. The npm package grows by the six language bundles and the i18n modules; the pack guard's ceilings below are raised for them.

### Changed

- **Developers:** pnpm 11.29.1 is 21 days old, so its release-age exception is gone:
  `minimumReleaseAgeExclude` in `pnpm-workspace.yaml` is empty again, and the commands under
  "Getting pnpm" in DEVELOPING.md no longer pass `--min-release-age-exclude=pnpm`.
- **Developers:** the npm pack guard's unpacked ceiling is 23,931,064 bytes
  (20 MiB before), raised by the measured growth of the translation catalogs
  that crossed it.
- **Developers:** the npm pack guard's entry ceiling is 1302 (1300 before),
  raised once by the two modules the RC4 source-size splits add.
- **Claude and Grok sign-out:** with one worker running, the warning now reads "…it keeps its
  session" instead of "…they keep their sessions"; the text for several workers is unchanged.

### Fixed

- **Share viewer and sign-in page:** only the signed-in app reports its UI locale; a share link, a share preview and the sign-in page make no locale call, and a 401 that signs the page out during the start leaves no signed-in mark.
- **Translations:** catalog fixes in every language after three terms audits: glossary wording, leftover English values, plural and number-neutral forms, and names that stay English.

Whole unit gate, migration check and full e2e ran at ec6a8384. Everything after it is covered: the catalog-only fixes by catalog reruns, and the share-locale code fix (f8100de3) by the whole unit gate, the migration check and the share, privacy and app-start specs.

## [0.9.53-RC3] — 2026-12-31

### Added

- **Qwen Image**, a new image provider (`qwen`): chats that make and edit images with Alibaba Cloud Model Studio's `qwen-image-3.5` on your own Model Studio API key and workspace (**⚙️ Settings → Providers → Qwen Image**: key, workspace id, region, default Singapore, and price scope, default International; **Test key** costs nothing). The relay runs each turn on Model Studio's async task API, polls it (`qwenImageTaskTimeoutMs`, default 600000) and resumes a running task after a restart; the chat's worker is an image-only worker with no agent SDK. Prompt rewriting is `direct` by default, `agent` on request; **Edit this image** sends the result back as the base with consistent edit, and a transparent background (`force_rgba`) turns consistent edit off with a note. Up to 4 images and 10 input images per turn. Turns are priced from Model Studio's price table (read 2026-12-31) and the usage each task reports, against Qwen's own daily cap (USD 5 by default, with its own **Allow for today**), shown as a **Qwen images** line in **Check Usage**. Agents start and drive Qwen sessions over `relay_tool` (provider `qwen`, `prompt_extend_mode`, `seed`, up to 10 `images`); a paired relay older than 0.9.53-RC3 refuses them with a note. See [Qwen Image](docs/providers.md#qwen-image).
- **Tests:** a fake of Model Studio's async image API (`tests/fake-qwen-images.mjs`: create, poll PENDING → RUNNING → SUCCEEDED or FAILED, the result download, 429 and `DataInspectionFailed` on demand) and `tests/qwen-image-session.spec.mjs`, end to end in the browser: set-up, a 1K generation, an edit with consistent edit, a transparent edit, a 429 retry, a moderation refusal and the cap. A test relay is pointed at the fake by a `node --import` preload; the relay takes its URL only as loopback http.

### Fixed

- **Qwen Image, a relay with nothing else on:** the empty screen and New Chat no longer say "setup required" when Qwen Image is the only provider on, and a Qwen chat's Send is no longer held back by "Refresh model metadata to send" (a Qwen chat reads no model catalog).
- **Qwen Image, sizes:** a size in the composer that Qwen cannot make (one kept from an OpenAI chat, say) goes out as `auto`, as in an OpenAI Image chat, instead of a 400.
- **Qwen Image, settings:** a save of the provider settings together with the cap fields checks both before writing either, so a refused switch or a cap that fails to save leaves nothing half saved.
- **Qwen Image, agents:** `update_session` image defaults on a Qwen session that name a Qwen-only field beside one Qwen refuses (`{ seed, quality }`) answer `IMAGE_INPUT_REFUSED`, like the same refusal without it, not `SESSION_SETTINGS_INVALID`.

## [0.9.53-RC2] — 2026-12-31

### Added

- Projects: **Settings → General → Projects → Release groups** (Manual, the default, Newest first or Oldest first) sorts every project page's release groups by release version (keys that are no version last); under Newest or Oldest first drags and Move up / Move down are off with a hint, and a paired relay's page follows the home relay's choice.
- Bots: a per-bot "Approval cards" flag (`forwardApprovals`, off by default) sends every card that blocks an agent (an agent's call waiting for Allow, the pipeline access, gate, hold and stall cards, the loop guard) with its summary, the session, the relay and the card's choices as buttons, also while OAR is open; at its close the message shows the outcome. Safety checks, sensitive-file and tool-permission cards, plans and forms stay the bare notice.
- Bots: with "Approval cards" on, a paired relay's approval card this relay's Inbox claims goes to the bot too, with that relay's name; a press answers it through the paired Inbox answer and its checks, an unreachable relay gets "Relay <name> not reachable, try again." with the buttons kept, its close there edits the message, and a card a bot of its own relay sent is not sent again.

### Changed

- Projects: the card for a new agent session that takes its creator's link to a project of this relay names the project and slice by their keys ("Project: … · Slice: …"; the ids stay in the call); an `update_session` whose later step fails after the link was set answers `filedTurns` too; the project's Usage dialog says that a session linked later brings its earlier turns along, and that only turns from before OAR counted usage do not count.
- Pipelines: a step session's project link follows the step that runs in it, set at each step's dispatch (a permanent or spawned executor's session too; on a paired relay only a session that pipeline made there, checked like a bootstrap's link, and another project's or slice's link is refused with `PIPELINE_STEP_LINK_REFUSED`); each turn books under the link its prompt was queued with, and a turn already booked keeps its slice.
- Project page: a slice's implementer, claimer or contributor session that no activity row shows maps to the root of its compaction chain from the slice's and milestone's live entries, so "Being verified" and the hidden owner-only Contributors list fold it to its root as they do for an activity row.
- Agent sessions: a `create_session` on this relay from a session an agent created, without the owner's "may create sessions", answers `REMOTE_RELAY_NESTED_SESSION` at once, before the calling session's context, the target's project, group and model checks, and any approval card or wait.
- Pipelines: a webhook's `202` with its run token is `Cache-Control: no-store`; the hook read shows a fan-out `itemKey` only where the segment sets `hook_visible`; a settle of a gate whose card this relay cannot take back answers `409` `owner_only` and leaves the gate to the owner; the run view marks a gate a hook settled with "settled by <hook>".
- Pipelines: the hook read lists a `hook_settle` gate whose card this relay cannot take back (missing, or another relay's) as `settle: false`; a settle of it still answers `409` `owner_only` and the owner still answers it.
- Projects: an agent's reopen of a verified slice on a paired relay whose home did not answer the write is refused at once with `PROJECT_OWNER_ONLY` and never waits in the outbox; while the home is away, a bad commit is refused first, a version other than the one last read does not wait, and the refusal carries the slice's version, as the home answers it.
- Projects: a `verified` or merged mark refused with `PROJECT_COMMIT_CHECK_FAILED` (missing, not on target) names the checkout the check read on the booker's relay, the tip of its remote-tracking branch with that commit's time, and the fetch to run; on a paired relay's project too, added by the booker's own relay.
- Pipelines: cancel, stop and `cancel_step` stop an agent or check step's own turn and withdraw its queued prompt (on a paired relay the turn is stopped, a queued prompt is not withdrawn) before anything else starts, the `finally` segment included; another turn in the session is left running, `read_run` shows the outcome as `turnStop`, and a session that does not stop is a warning in the relay's log.
- Pipelines: the stop of a cancelled step also covers a prompt or reminder whose send had not answered yet and the maintainer's nudges into its session; a step cancelled before its prompt went out sends none.
- Telegram bots: a button press in the bot's linked chat answers a relay's approval card with the pressed choice, as the Inbox does ("Allow once" once, "Allow for this session" for the session), and the relay's loop guard and pipeline cards; a settled card answers "Already settled: …". Safety checks, sensitive files and tool permissions stay "Answer this one in OAR.".
- Pipelines: a step's stop waits 10 seconds in all; a send still out after that is no longer taken for ended (the step says `failed` until it lands, then its turn is stopped and `turnStop` says what came of it), and a nudge whose send would start after the step was cancelled is refused.
- Projects: the backfill answer route (`POST /api/projects/:projectId/backfills/:backfillId/answer`) needs the card's `version`: none or a malformed one is `400` `PROJECT_INVALID` (`details.field: "version"`), a stale one `409` `PROJECT_CONFLICT`; the Confirm toast says what each merged slice's commit check found (found on the target branch, still pending, not found, not checked) instead of "their commits checked"; the slices a Confirm adds read "Slice X added by a backfill, confirmed by the owner" under the proposing agent; each slice in the Confirm's answer names the state it was `filed` as.

### Fixed

- **Project usage modal:** on a paired relay's view, usage that does not come says the home or this relay runs an older OAR (not "not counted"), and a third relay's line says its share shows on the home's page; the texts say a link brings at most the newest 2000 earlier turn rows. The API reference names `usage` (only with `?usage=1`) and `usageSums`.
- **Tests, Telegram presses and the commit-check hint:** the card-close and webhook press tests expect "Already settled: <outcome>" for a settled card and an answered loop guard, keep the agent's question as the stored card it is (still "Answer this one in OAR."), pin the maintainer's Allow as refused, and the refusal-hint test passes the platform and checks both posix and win32 quoting.
- **Tests, Windows unit run:** the MCP gateway handoff tests give their env the USERNAME a Windows worker has and expect the data folder as the worker resolves it; the pinned agy copy test reads the copy's ACL and checks the refused delete only where the process does not get past ACLs; the script job test retries removing its temp folder.
- **Projects, stale merged marks:** a slice row no longer shows "merged" for a merged mark of earlier work (the slice was sent back, or implemented again with another commit); it now agrees with the release card, using the same rule (`project-merged-mark.mjs`). A verified ok check of the old marked commit after rework leaves the stale mark alone; only an explicit mark merged sets it anew.
- **Tests, route servers on a fetchable port:** the Gemini plan, pipeline and pipeline trigger route tests listen through `listenOnFetchablePort`, so a drawn port that fetch refuses no longer fails them.
- **Waiting questions and the maintenance-hold banner:** a waiting question no longer opens its session over the Projects or Pipelines page, and beside an open desktop sidebar the pending-action banner (maintenance hold, suspend, restart) centres over the main pane instead of overlapping the sidebar.
- **Install docs, exact pins from the release tarball:** the steps make the bin folder with `mkdir -p` before they link `oar` into it.
- **Docs, Check Usage:** the web UI guide says the Cost / Tokens switch also turns the figures around the charts to tokens, with a "money" mark on amounts that are money only, and the Gemini plan section reads as the 0.9.52 notes do.
- **Projects, queued updates:** a queued `update_slice` with a state change and `append_note` is no longer lost silently on a paired home relay on an older OAR. Below tracker level 9 the note goes as its own write once the state change landed; a home that takes no note tells the calling session once (`PROJECT_NOTE_NOT_APPLIED`).
- **Projects, Mark verified…:** a full commit id typed in capitals or with blanks around it is trimmed and lowercased before its commit check runs; anything else is refused with the full-id message before any check runs.
- **Update check, release candidates:** a stable relay is never offered an `rc`/`RC` prerelease (an RC relay follows the `rc` channel), and RC10 now sorts above RC2.
- **Claude, model switch at the retry limit:** the fresh session's run no longer counts as a retry, so a message that had used up its retries runs again as the note says instead of failing while a fresh start waited for the next message.
- **Claude, model switch with an older relay:** the note no longer promises a new run that a relay without the model-switch hand-back may not give; the run that comes says it starts fresh.
- **Gemini Plan, tests:** the check that agy is killed hard after its SIGTERM grace runs on a fake clock tied to the real grace, so it no longer fails on a loaded machine.
- **Browser specs, flakes:** late images above the message read are let in when the test says, not after a 1.5 s timer, and stay under the transcript's picture caps, so the CLI offline line showing up later no longer moves the message read; Claude Cloud's Stop waits for its confirmation dialog and the stopped row gets the turn timeout; the Check Usage "money" mark is checked to be there before it is checked hidden.
- **Session groups, tests:** the phone row menu's long press goes to the row on screen, found again when a live repaint replaced it between the test's two browser round trips, so the menu check no longer fails on a slow machine.
- **Browser tests, four flaky specs:** the Codex billing toggle, card links, new sign-in notice and 🔥 active filter specs wait for the app's start and its live socket (and the list fetch made on connect) before they act; the billing spec turns off the relay's background model check that could reach its counting server; the age-out check starts 25 seconds before the window's edge instead of four.
- **Check Usage, tests:** the kept-cards check is two tests of two page starts each, waits for the app's start to finish instead of an idle network, and reloads only after the closed modal's history entry is gone, so it no longer runs out of its time under moderate load with the Copilot card still muted.
- **Secrets, tests:** the `value_file` check that a file swapped after the read is refused swaps it once the file is closed, so on Windows (which refuses a rename over an open file) it reaches the file-identity check instead of storing the original file.
- **Conversations, draft on a quick switch back:** a conversation list read while the draft of the conversation just left is still being saved no longer empties that draft, so clicking straight back shows the text typed there; its browser test also waits for the app's start before it opens a phone's list, which the start's open of the last conversation closed again.
- **Pipelines, agents' Inbox card:** Undo and OK cover only the changes the card showed; ones the session made after it was drawn come on a later card. Undo leaves a tag, group or move that the owner or a later change touched since (an agent's group that still holds a pipeline or a sub-group stays), and says how many it left (`skipped`).
- **Tap targets, tests:** the pages open once the app's start is over, and the repo browser's crumbs are measured once the breadcrumb shows the open folder and is drawn, and again when none is drawn at the count (a crumb under 28px still fails every time), so "repo crumbs: none drawn" no longer shows up on a loaded machine.

## [0.9.53-RC1] — 2026-12-30

### Added

- **Pipelines: webhook runs with gates.** The webhook's `202` carries a run token (`X-OAR-Run-Token`) to poll the run and answer gates marked `hook_settle`; `hook_visible` picks the outputs it may read.
- **Projects: evidence from another repository.** `update_slice` with
  `repo` books an implemented, verified or merged commit that lives in
  another repository; it is checked only in a checkout of it, else shown
  as unchecked, and never counts for the project's own repository. Such
  a booking for a paired home relay on an older OAR is refused before it
  is sent.
- **Projects: backfill shipped history in one call.** `update_project` with `backfill` books up to 50 shipped slices (implemented or merged, each with its full commit); they count nowhere until the owner confirms the one Inbox card, which then checks the commits once; Discard removes it, and a backfill never sets verified.
- **Projects: the owner marks a slice verified by hand.** "Mark verified…" in a slice's ⋮ (implemented, or ready and in progress after a confirm) takes an optional note and the commit; on a project with a repository the commit check runs first and a failed one asks once to verify anyway; history says "verified by the owner", an "owner verifies" card is answered, and the sessions that worked on it are told; on a paired relay's project too.

### Changed

- Project page: the page funnel has a Releases section below Milestones (All, Open, Released, each counted); it filters the release groups with their milestones, is kept per project in this browser and lights the funnel when not All, on a paired relay's page too; a group's Move up and Move down pass the groups it hides.
- Project page: every slice state chip has its own colour in both themes (planned dashed grey, ready teal, in progress amber, implemented violet, verified green instead of blue; dropped stays muted and struck through), with its label kept.
- Project page: an in-progress slice spins while the session that claimed it works (a turn or a background task), also when that session carries no project, was compacted since, or runs on a paired relay; its milestone follows, an open page follows its turns, and "Running now" is unchanged.
- Project page: the Usage block moves into a 📈 modal in the header with a tab per part (In all, By milestone, By slice, By week, Relays, Notes), read only when it opens, so opening and refreshing a big project no longer loads it; an unfolded slice, milestone or release group shows its own usage sums.

### Fixed

- **Claude, model switch on an idle session:** when the old transcript cannot be resumed on the new model, the message runs again in a fresh session with the recent conversation carried over, and a session whose turns keep failing stays amber in the list instead of going green between failures.
- **Pipelines list, Group by:** the choice is kept in this browser and survives a reload or an app relaunch; search and the chips stay per tab.
- **Release checks:** an agent's Claude session is offered `relay_tool`'s `backfill` field, the runtime route inventory lists the new backfill, verify and hook-run routes, and a relay that has only started writes no relay id; the id is still made on its first use.

## [0.9.52] — 2026-12-29

### Added

- **Check Usage, Gemini plan:** the charts show what the turns would cost
  at Gemini API prices, marked "estimate, unconfirmed" and not charged,
  the same way the Claude subscription tabs show theirs, with Tokens mode
  as before. A model without a price is named with its tokens, never
  guessed. Turns since 2026-12-26 are priced once at the relay's start.
  On a project's page the figure counts as an estimate, with a note.
- **Projects: a slice update waits for a paired relay that is offline.**
  An `update_slice` that changes the state (not to dropped or planned),
  with its commit, branch and check note, or appends a note is queued when
  the project's relay does not answer: the answer says `status: "queued"`
  and what waits, and the update is delivered in order, once, when the
  relay is back. One that needs an agent right on the slice as this relay
  sees it is not queued. Every other write still fails at once with
  `PROJECT_HOME_OFFLINE`.
- **Projects: usage that was missed is counted later.** A turn whose
  booking failed is counted by its next usage report, once. Setting a
  session's project or slice (`update_session`) counts the session's
  earlier turns that no project counts yet under it, and the answer says
  how many (`filedTurns`). A `create_session` without `project` and
  `slice` gives the new session the calling session's project and slice,
  also on a paired relay; `project: "none"` or another project overrides
  it.
- **Projects: an inherited link is checked with the project's relay.** A
  new session that inherits a project a paired relay keeps is created at
  once, and that relay is asked right after: a paused project asks you on
  the calling turn, an archived, deleted or unknown one takes the link off
  the new session and the calling session is told, and while that relay
  does not answer the link stays, marked unchecked. Until that relay
  answered, the new session's project calls there wait for the answer, and
  its turns are kept here and reach the project only once the link is
  checked; a dropped link leaves them as usage with no project. Until
  the link is checked,
  the home learns only an opaque session id while it decides:
  not the session's title, provider, model or slice, and not the session
  that created it, and it keeps nothing under that id unless the link is
  checked. A link set again while that relay was asked is not dropped.
  After a drop, a session in a group attached to the project shows
  there as a member of that group. A new session does not inherit a
  milestone link. A waiting link is not counted in `usage_unattributed`,
  and turns held with it no longer keep back this relay's usage snapshot.
- **Projects: usage across relays stays current.** A paired relay sends
  its usage of a project with each of its project calls to the project's
  relay, and that relay asks the paired relays every 10 minutes, so the
  totals no longer wait for the project page to be opened. `read_project`
  gives the time of each relay's answer (`usage.paired.peers`, no relay
  is named). The usage
  of a relay that is no longer paired is kept and still counts, marked
  `unpaired`. A moved project takes the relays' usage with it, and the
  other relays follow the move when its new relay asks them, once the old
  relay confirms it.
- **Projects: who works where, live, across relays.** A slice on the
  project page shows a chip for each linked session that works on it:
  "● working · relay A · implementing (model)", "waiting on a card", or
  "no news" once its relay was silent for 2 minutes. A tap opens the
  session; several sessions fold into a count. A pipeline step shows its
  step's name, and a milestone's head says "N agents active". Each relay
  tells the project's relay when one of its linked sessions changes state,
  over the event fetch the relays already run, so it shows within seconds.
  Only state is sent: ids, relay, role, model name, state and a time.
  `read_project` has the same as `activity` per slice and milestone and
  `agentsActive` per milestone. A session can be linked to a milestone
  in place of a slice (`milestone` with `project` on `create_session`
  and `update_session`), for orchestrators and leads; it shows at the
  milestone. Both relays need this version; an older one shows nothing.
- **Projects: a warning for usage that is not attributed.**
  `usage_unattributed` shows when turns were booked under a project link
  stored unchecked while the project's relay was offline, or under a
  project or slice that relay does not know. It names ids, turn counts and
  codes, and goes once the link is checked or corrected.
- **Projects: a slice lists its contributors.** Every session that claimed
  the slice, booked it implemented or verified, or ran a turn on it, each
  once with its relay and its role (implementer, checker or helper; a
  pipeline step gives its segment, such as a gate's). The slice page shows
  them under the unfolded slice and `read_project` lists them as
  `contributors`; the compact view gives their count. `implementers` keeps
  its meaning.
- **Pipelines: step sessions carry their run's project and slice.** A step
  session of a run with `project:` is set to the run's project and slice
  when it is made, so its turns count in the slice's usage, also when the
  step runs on a paired relay that shares projects with this one. A step on
  a paired relay is written to the slice as its session there, with the
  run, step and segment kept beside it.
- **Projects: release groups reorder by drag.** On a project's page a
  release group's head drags like a milestone's, with the mouse or after a
  long press by touch; a line shows where the group lands. For the keyboard
  the group's **⋮** has **Move up** and **Move down**. Folded groups and
  their Single slices stay folded. The order is the one `next_slice` goes
  by, so the first open group's slices come first. Who may change a group
  may move it. Moves made quickly in a row are sent one after the other;
  if a group changed elsewhere meanwhile, the page reads it again and tries
  once more before it says so and shows the order as it stands.
- **Projects: "+ add Release" in the head of the releases section.** The
  control for a new release group sits beside the **Releases** heading
  now, in place of the button below the groups; it opens the same dialog.
- **Check Usage: Tokens mode shows tokens outside the charts too.** With
  the switch on Tokens, the spend figures around the charts show tokens:
  today, this month and per cycle, per model, the last turn and the
  session, and DeepSeek's spend by model (as cache hit, cache miss and
  output). Amounts that are money only stay as they are and get a small
  "money" mark: caps, budgets and their meters, balances and credits, the
  Copilot billing rows, Cursor's pools, the image spend and DeepSeek's
  search cost. A figure the relay has no token count for stays in money
  with the mark. Cost mode shows what it showed before.
- **Codex chats switch between the ChatGPT plan and the API key.** A chat
  on the Codex engine has a **Billing** field (`ChatGPT plan | API key`) in
  the composer's **⚙** settings while both sides are ready: signed in to
  Codex, and an OpenAI key saved with its Codex chats on. A press moves the
  chat to the other side between turns and keeps its thread; if the chat
  cannot continue there, it stays on the billing it had. The switch is
  refused, with the reason, while a turn or a background command runs, for
  an archived chat, when the other side is not ready or does not offer the
  chat's model, and at the monthly spend cap for a move to the key. Each
  turn is booked on the billing it ran on: plan turns have no cost, key
  turns are priced and count against the cap. Only the owner switches, in
  the composer. See [OpenAI API](docs/providers.md#openai-api).
- **Pipelines: hold the relay until it is idle, then reboot the host.** Two
  new segment types for planned host maintenance. `relay_hold` is a gate:
  while it waits, no prompt goes to a session and no other pipeline step,
  run or schedule starts; what runs is left to finish. It gives `idle`
  once turns, sub-agents, background tasks, other runs' working steps and
  open CI runs are gone for a settle time (default 2 minutes), or `idle:
  false` with the reason at its deadline. Monitor tasks and old watcher
  tasks do not block, each decision is in the step's log, and a
  `busy_command` names more to wait for. `relay_reboot` takes the gate's
  `hold_id` and reboots the host (Linux, `systemctl reboot`), with a dry
  run. The hold ends by itself: at the deadline, some minutes after idle
  without a reboot, when the run ends, fails or is cancelled, and when the
  relay restarts. While held, the app shows a banner with **Release now**:
  the owner ends the hold at once. `relay_info` and `list_relays` show
  the hold as `maintenanceHold`. A run started by a paired relay can
  neither hold nor reboot this relay. See
  [Planned host maintenance](docs/host-maintenance.md).

### Changed

- **Pipelines:** a text input takes a number from `run_pipeline` or a
  calling pipeline as its decimal text, a boolean input takes `"true"` and
  `"false"`, and a `dedupe_key` inside `inputs` is refused with a pointer to
  the top-level field.
- **Developers:** the npm pack guard's ceilings are a fixed budget, 1300
  entries (1240 before) and 20 MiB unpacked (19,428,100 bytes before),
  raised only on purpose and no longer with every change that ships a
  file; within 2 % of either, the guard's run prints a warning and passes.
- **Project page:** a slice's Contributors list is hidden when it names only
  the slice's owner session, and it no longer gives such a slice a fold.
- **Pipelines:** `read_run` compact lists at most 20 failed fan-out items per
  entry, then "+N more", and lists items `failure.skip` ended as skipped
  under `skipped` with their code and clipped message; `full` is unchanged.
- Docs: the 0.9.52 changes; screenshot files renamed.
- **Check Usage, DeepSeek:** the peak bar ("Peak prices now") moved up,
  between the balance and the spend, so it shows without scrolling.
- **Links in question cards open in a new tab.** An `http://` or
  `https://` address in a card's question, its recommendation or its
  folded **Details** is a link, in the session, in 📓 Questions and in the
  Inbox, a paired relay's cards included. Everything else in a card stays
  plain text.

### Fixed

- **Check Usage, DeepSeek:** price table re-checked, date updated.
- **Projects:** an agent's reopen of a verified slice on a paired relay's
  project is refused at once while that relay is off or older updates wait,
  as it is when the relay answers, instead of being queued and refused later.
- **Pipelines:** a pipeline's maintainer that also holds a run or edit grant
  for it can nudge its case's step again; a grant alone still never nudges.
- **Pipelines:** a script step that exits with an error or times out names
  why: its step error ends with the last of the script's stderr (at most 20
  lines and 2000 characters, secrets redacted), and a send-back hands that
  on to the step it goes to.
- **Project page:** in Close as release, changing Release version also
  changes the notes' "## <version>" first line, as long as that line is
  still the one the dialog wrote; an edited heading stays as typed.
- **Usage:** in the card's Tokens mode, the Claude API "Estimated today" hint
  and the DeepSeek spend hint without a since date no longer say unpriced
  tokens or models are "not included" next to a token total that counts them.
- **Projects:** `next_slice` offers a ready slice whose dependency was
  dropped, as the verify note already treats it; a planned or unfinished
  dependency still holds the slice back.
- **Developers:** `npm ci --omit=dev --ignore-scripts` in an unpacked
  release tarball installs every package exactly at its shrinkwrap pin; it
  failed before, because the packed `package.json` still listed the
  devDependencies the shrinkwrap leaves out (see
  [Exact pins from the release tarball](docs/install.md#exact-pins-from-the-release-tarball)).
- **Pipelines:** `failure.skip` never turns a finally step that a stop cut
  short (`stopped_by_control`), a refused relay hold (`relay_hold_refused`)
  or a failed host reboot (`reboot_failed` and the hold's own reboot codes)
  into a skip; the step holds as without the key.
- **Check Usage:** the Codex and Claude cards the relay sends carry the time
  they were read, so a newer relay reading of them replaces an older one kept
  in the browser when the modal opens; before, the Codex card and a Claude
  card without an account answer came without a time and the browser's older
  copy stayed. A Claude Cloud card without an account answer carries no read
  time (its last turn holds no credit), so its tab reads the account and
  shows the credit, also right after a cloud turn.
- **Pipelines:** a gate card's question has its placeholders filled, as its
  details do, and is cut at 500 characters after filling.
- **Settings:** the tab strip fits all its tabs on Linux too.
- **Projects:** a slice whose implementer's session was compacted no longer
  shows *Being verified* while that same session goes on working in it.

## [0.9.51] — 2026-12-28

0.9.51 also ships the changes of 0.9.50, which was not released on its own;
they follow in the next section. Coming from 0.9.49, read both.

Highlights: **MCP servers grow up.** Test a server and accept its tools
before any session sees them; a tool that is new or changed later stays
hidden until you accept it again. Local (stdio) servers and npm packages
are served, and pipeline steps can name the MCP servers they get.
**Pipelines are easier to find and arrange:** search, tags, pins, groups
and families in the overview, a **Paused** switch of your own, and your
Quick switches in the chat header. **Untrusted text in pipelines:** mark an
input as untrusted, and text from outside reaches agent steps fenced as
data, also through called pipelines and paired relays. Steps that are sent
back are told what you sent the earlier attempts, and a step that forgets
its `step_result` is reminded once. **Codex plan mode** now runs every
command inside Codex's read-only sandbox, and git reads there start no
program a repository's config names. Seven database migrations on top of
0.9.50's four: going back to 0.9.49 means restoring the backup made before
the update (see Upgrade notes).

### Added

- **Finding and arranging pipelines.** The pipelines overview gets a
  search (`/`) over the key, the title and the use line; tags (🏷) with a
  chip per tag to filter by; a **Needs attention** chip; a sort by name,
  last run or last change; pins (📌) that keep pipelines at the top, in the
  order you drag them; and a Quick switches bar (⚡ on a row) with the
  switches you flip most. A **Paused** switch of your own holds a pipeline
  like `run.paused: true` without editing its file. Pins, tags, Quick
  switches and the pause switch belong to this relay, make no revision, and
  only you change them (see
  [Finding and arranging pipelines](docs/pipelines.md#finding-and-arranging-pipelines)).
- **Groups and families.** Group pipelines into named groups (drag a row in
  or use 📁), reorder them, or view them by family: the pipelines that call
  each other.
- **Quick switches in the header.** Flip your Quick switches from anywhere
  through the ⚡ menu.
- **Agents may tidy up.** With a new switch on, agents may tag pipelines and
  sort them into groups; each change shows in your Inbox with Undo. Pins,
  Quick switches and the pause switch stay yours alone.
- **Untrusted text in pipelines.** Mark a pipeline input `untrusted: true`
  for text from outside, such as a mail or a form; an `http` segment's
  outputs are always untrusted. An agent or check step gets such text in a
  fenced block under a line that says where it came from and that it is
  data, in its Inputs list and where a placeholder fills it into the
  prompt; a value handed on unchanged keeps the mark. The editor warns
  (`untrusted_tools_open`) when a step reads untrusted text with its tools
  open (see [Untrusted text](docs/pipelines.md#untrusted-text)).
- **Untrusted text follows a pipeline call.** Text a called pipeline took
  from outside (an http answer, an untrusted input) stays marked and fenced
  when its outputs come back to the calling pipeline, also across paired
  relays (an older paired relay's outputs count as untrusted), in the
  maintainer's case prompts, and in `read_run`.
- **Orders survive a send-back.** When a step is sent back or retried in a
  fresh session, its new attempt is told what the maintainer and you sent
  to the earlier attempts, including what you typed into a failed step's
  session before **Retry** or the send-back.
- **One reminder for a forgotten step_result.** An agent whose turn ends
  without handing in its step's result is reminded once, in the same
  session.
- **Placeholder defaults.** `{{ x | default: "none" }}` fills in a text when
  a value is missing or empty, instead of holding the run. The editor now
  warns `placeholder_syntax` ("… is not a placeholder: the only filter is
  | default: "<text>"") at any other `{{ x | ... }}`; such text still runs
  as before. A secret with a default, or a default over 200 characters, is
  a problem. A placeholder name no run fills (a misspelt segment, a bare
  name) warns `placeholder_name`, and a default in a cmd script's argument
  is checked for the characters cmd refuses.
- **The relay's own name in pipelines.** `{{ run.relay }}` in pipeline
  texts and `OAR_RELAY` for scripts give the relay's own name, so one
  pipeline file works on every relay.
- **Pick the model per run.** A pipeline's executor `model` and `effort`
  take placeholders, e.g. `{{ inputs.model }}`, so one segment can run with
  the model a run asks for; values from untrusted text are refused. An image
  step prices its spend limits at the model it fills in. An executor `cwd`
  placeholder that reads untrusted text, from a called pipeline too, is
  refused as well.
- **MCP servers for pipeline steps.** A step's executor names the MCP
  servers its session gets in `mcp` (at most 8, each optionally limited to
  some of its tools); the session gets exactly those. It works with every
  `tools` setting, a server needs **Pipelines may use this server**, and
  every output of a step with servers counts as untrusted. Before each step
  the servers are checked again, and one that cannot serve fails the step
  with `executor_mcp_unavailable` before a session is made (see
  [Executors](docs/pipelines.md#executors)).
- **MCP servers: tools are pinned.** **Test** lists a server's tools with
  their parameters, and **Accept tools** accepts the set the panel shows. A
  tool that is new or changed since then stays hidden from every session
  until you accept it again, and the row shows what changed. A server can be
  switched on only once its tools are accepted. Invisible characters
  (control characters except tab and newline, zero-width and bidi
  characters and the like) are taken out of a tool's names and texts before
  it is shown, accepted or served. A tool is hidden as `invisible characters`
  only when two of its keys become the same that way, and as
  `schema too deep` when its schema nests deeper than 32 levels. A set you
  accepted before this update whose tools held invisible characters shows as
  changed and needs a new **Accept tools** (see
  [MCP servers](docs/mcp-servers.md)).
- **Local (stdio) MCP servers.** A server can now be a command the relay
  runs: one process per session and server, started on first use in the
  session's folder or in a fixed folder you name (**Folder**), with only a
  small environment plus the variables you give it. A crash restarts it
  after 1, 5 and 30 s, then it stays down; **Test** shows its error output. A local server can also run an npm package at an exact
  version: **Install** fetches it without running any install scripts, and
  the server can be switched on only after you looked at the package card
  and pressed **Confirm package**. Another version needs a new confirm and a
  new accept of its tools. Agents can add local servers only while
  **Agents may add local (stdio) servers** is on, as well as **Agents may
  manage MCP servers**.
- **Legacy SSE MCP servers.** Servers that speak the older SSE transport are
  served too, one stream per session. The endpoint the server names must be
  on the same origin as its URL, and redirects are not followed. An event
  over the size limit ends the stream with "an event was over N bytes".
  Requests the server sends on the stream are refused, a bounded number at a
  time.
- **Agents may manage MCP servers.** With **Agents may manage MCP servers**
  on, agents can add, test, switch on, edit and delete MCP servers through
  `relay_tool`; stdio servers need a second switch. Agents get the same
  checks as you, and each change leaves a notice in your Inbox.
- **Agents may store secrets.** Agents can store secrets (`set_secret`, with
  a `value` or a `value_file`) but never read them back. They can replace a
  secret you made only if you turned on **agents may replace**. Settings
  shows who made each secret.
- **A server an agent points at your secrets waits for you.** When an agent
  adds an MCP server, or points one somewhere else, and it names a secret
  you made, the server makes no connection, not even a test, until you
  accept it in Settings → MCP servers: use **Accept** or **Reject** on its
  row. **Reject** switches it off and takes your secrets out of it. If an
  agent later changes where it points or which of your secrets it names, it
  waits again; your own edits never do. Secrets made by agents don't count.
  A stdio server's environment and a server's extra headers are part of
  what you accept: an agent adding, changing or removing an entry, or giving
  a new value to a secret there that agents can write, makes the server wait
  for you again.
- When the relay stops a session worker, it now asks the worker to stop
  first and gives it time to end on its own. The worker's cleanup then runs:
  its turn's usage is booked and its CLI is ended. Only what is still
  running after that wait is ended by force. You can set the wait in
  Settings → General → **Grace period when the relay stops a worker**: from
  **None** (stop at once, as before) up to 30 s in 0.5 s steps, 3 s by
  default. It applies at once, without a restart. Workers stopped together
  share one wait. The stop never takes another session's worker, or anything
  that worker started, along with it.
- **Projects: a slice's dependencies are editable.** The slice's **Edit**
  dialog has a **Depends on** field, and `update_slice` takes `depends_on`,
  the whole list (`[]` removes them all). A dependency that was dropped no
  longer counts in the warning that a slice was verified before its
  dependencies.
- **Projects: `update_slice` takes `milestone`,** to move a slice to
  another milestone with the same rights and refusals as `slices.move`.

### Changed

- **Codex plan mode runs every command inside Codex's read-only sandbox as
  well as under OAR's command list,** and git reads there no longer start
  programs named in a repository's config (external diff, textconv,
  fsmonitor, filters).
- In Codex ask, agent and autopilot chats, git commands run with fsmonitor
  and external diff switched off, so git can be slower in a very large
  repository that relies on fsmonitor. Codex asks about the programs on
  OAR's list, and OAR accepts each once.
- **Pipelines:** `read_run` compact lists failed fan-out items with their
  clipped error.
- **Pipelines:** cards no longer cut a long maintainer note silently; a cut
  text ends with a clip marker.
- **Pipelines:** steps are no longer reminded after you stop a turn, and a
  new attempt is told only what you typed to the earlier one. Stopping a
  turn after its step_result was refused now fails the step with
  `port_check` instead of leaving it running.
- **MCP servers in agy and Grok sessions:** the local forwarder no longer
  reads the relay's agent key. It swaps a one-time code from a private file
  at the gateway for a token bound to that server, and renews it at the
  gateway while the session and the server allow it.

### Fixed

- **Codex plan mode:** the two plan-mode issues the 0.9.49 and 0.9.50 notes
  left open (no OS sandbox, programs named in a repository's git config)
  are fixed; see Changed.
- **Pipelines:** a gate is fenced when it reads untrusted text through a
  placeholder. A step whose run can't be read fails (`run_unreadable`)
  instead of starting unfenced. An overlong list of marked names from a
  paired relay marks everything. An untrusted value in a model or effort
  placeholder holds the run at once.
- **Pipelines:** a `{{ inputs.<port> }}` placeholder takes the mark of the
  step port's source, so a port named differently from the pipeline input
  it is wired from is fenced as well.
- **Remote relays:** a turn stopped on a paired relay now reads as stopped,
  not failed, so a pipeline step running there gets no step_result reminder
  after a Stop.
- **Projects:** Claude agents did not see `slices.move` in `update_project`;
  they do now.
- **Projects: the project page nests by release group.** Each group is a
  fold with its milestones and its single slices (an open one unfolded, a
  released one folded, remembered in this browser). A slice put into
  another group than its milestone's shows there and stays greyed in its
  milestone with → and that group's key. Milestones in no group follow
  below. A paired relay's page shows the same nesting, read-only.
- **Projects on a paired relay:** its view of the project page no longer
  shows the session that made or closed a group or milestone on a third
  relay.
- **Sign-in:** when the token was right but the browser did not keep the
  session cookie, the sign-in page now says so, instead of showing the
  sign-in again (see
  [Troubleshooting](docs/troubleshooting.md)).
- **Gemini (Google AI plan):** the *Why:* text's path scrub no longer shows
  the last part of a path when that name only stands inside a longer name
  (two short paths with spaces between them).
- **Gemini (Google AI plan):** agy's command list right after it starts no
  longer opens an empty background turn that could hold the next message.

### Upgrade notes

- **Seven database migrations, 0086 to 0092, on top of 0.9.50's 0082 to
  0085; the schema goes to 92.** They add the MCP agent changes, secrets,
  pins, tags, Quick switches, the pause switch, groups and agents' organize
  changes, and the wait on a server an agent points at your secrets, and
  switch registered MCP servers off in the pipeline step sessions made
  before the update.
  With backups on, the relay first writes a copy of the database named for
  the version it replaces (`oar-<version>-<date and time>-pre-update.db`);
  if backups are off, run `oar backup` before the update.
- **Downgrading:** 0.9.51 moves the database to schema 92 (migrations
  0082-0092). OAR 0.9.49 refuses to start on it (`DB_SCHEMA_NEWER`, exit
  code 78). The only way back is the backup OAR made before the update
  (Settings → Backups): restore it, then start 0.9.49. Everything done on
  0.9.51 after that backup is lost.
- **Pipeline steps** now get only the MCP servers their executor names in
  `executor.mcp`; a step that names none gets none, even servers that are on
  by default. Step sessions kept from before the update have their MCP
  servers switched off once by the upgrade. If a step needs a server, name it
  in its `executor.mcp`.
- **Placeholders:** a saved pipeline with `{{ x | ... }}` text other than
  `| default:` shows a `placeholder_syntax` warning and runs as before.
- **The 0.9.50 upgrade notes apply as well** (its four migrations run in
  the same update). Coming from 0.9.48 or older, the 0.9.49 upgrade notes
  apply too.

### Known issues

- In OpenAI/Codex chats in agent mode, a long command that waits for OAR's
  approval shows no live background row and no Stop button; its result and
  exit code arrive when it ends. A fix is planned for 0.9.52.
- A local (stdio) MCP server whose command or folder an agent can write to
  runs those files as they are at the time, with the secrets you gave it.
  Accepting a server covers its settings, not later changes to those files.
- On Linux and macOS, if every process of a worker ends during the stop
  grace and only an orphan it started during the grace is left, the stop
  reports a graceful end and does not stop the orphan, because orphans are
  reparented and can't be traced back to the worker.
- A step's `model` and `effort` refuse values from untrusted text, a called
  pipeline's outputs included, but the untrusted mark does not yet follow a
  script step's outputs: a value passed on that way can still fill them. A
  fix is planned for 0.9.52.
- Codex and OpenAI API chats: on Windows, and on a host where Codex's
  sandbox self-test has failed or has not passed yet, plan mode declines
  every command Codex asks about; the other modes work there as usual.
- **Codex usage on a stop:** the relay now asks a Codex worker to stop and
  waits the grace period first, and a worker that ends within it books the
  calls of the turn it was in. When the relay ends the worker by force
  (grace **None**, or the worker still running after the wait), those calls
  may still go unbooked.
- The 0.9.50 known issues apply otherwise; the Codex usage item above
  replaces its "Codex usage on a relay stop".

## 0.9.50 — not released on its own

Its changes ship in 0.9.51.

Highlights: **MCP servers.** Register MCP servers of your own on the relay,
and switch them on per session; the relay's MCP gateway adds the server's
credential, so the session never sees it. Only http servers are served in
this release. Projects get **release groups**: collect milestones and slices
into a release, and close the group as the release step. A pipeline's new
**Agent edits keep agents may run** switch lets agents you gave an edit
grant save it without switching agents may run off. Codex's web search and
sub-agents can be switched in Settings → Tools, a Codex turn at the ChatGPT
plan's limit pauses instead of failing, and DeepSeek no longer prices the
web searches DeepSeek stopped billing. Four database migrations: take a
backup before the first start (see Upgrade notes).

### Added

- **MCP servers:** Settings → **MCP** lists the MCP servers you register on
  the relay, with an add and edit form, an on switch and a health dot. A
  server names its credentials (a header or environment values) by secret
  name from Settings → Security → Secrets; the form never holds a value, and
  a secret an MCP server names cannot be deleted. A URL is `https://`, or
  `http://` for a loopback or private address with **Allow http://** ticked.
  A new server starts off. Only the owner, in the browser, registers,
  changes and deletes servers.
- **MCP servers: http only.** stdio and sse servers can be registered but
  are listed off with a reason: the gateway does not serve their transport
  yet, and they cannot be switched on for a session.
- **MCP servers in a session:** a server you switched on reaches a session
  through the relay's MCP gateway on a loopback port. The session's CLI gets
  the gateway's address and a token bound to that session, never the
  server's own credential, which the gateway adds. A server is off for every
  session until you switch it on in Settings → **Tools** (a row per enabled
  server, Global and per provider) or in a session's **🧰 Tools** tab, group
  **MCP servers**. Switching one on applies from the next turn (the CLI
  restarts while idle and resumes the same session); switching it off acts
  at once, at the gateway. Every text a server returns reaches the agent
  fenced as untrusted data. A server that is down answers its tool calls
  with an error and does not stop the session from starting.
- **MCP servers: which providers.** Claude, Claude API, DeepSeek, OpenAI API
  (Claude Code engine), Gemini API, Gemini (Google AI plan) and Grok are
  wired. Copilot, Codex, OpenAI API (Codex engine) and Cursor sessions show
  the server greyed out and cannot use it. Gemini (Google AI plan) and Grok
  start a small local forwarder per server (`oar-mcp-bridge`), which makes
  its own session token from the relay's data folder, so no credential goes
  into their MCP config. The forwarder makes that token again before it runs
  out, so agy and Grok sessions renew their gateway token on their own, even
  within a long turn; the gateway still checks the session, the server and
  the session's tools on every call.
- **MCP servers for agents:** `relay_tool`'s `tools` takes `mcp.<name>` for
  a registered server, within the relay's Tools defaults
  (`TOOL_ABOVE_DEFAULT`); `relay_info` lists the servers in `mcpServers`,
  `list_sessions` names the ones on in `mcp`, and `read_session` shows each
  with `on`, `available` and a `reason` when it is not. A server the relay
  does not have, a provider that is not wired, a disabled server, a server
  whose transport the gateway does not serve and a relay of an older OAR are
  refused with their own codes (see
  [agents together](docs/agents-together.md)).
- **MCP servers: "Pipelines may use this server"** is a checkbox of the
  form. It is stored but not used yet: pipeline steps get no registered MCP
  servers in this release.
- **Release groups:** a project's page has a **Releases** section above
  the milestones. A release group collects whole milestones (open, closed or
  parked; they keep their state) and single slices; a slice sits in one
  group at most, and each slice row shows its group as a chip, with
  **Release group…** in its **⋮** menu. Closing a group is the release step:
  it records the version, the release commit as given, an optional tag, the
  slices that shipped and the ones dropped, and release notes drafted from
  the slice titles, editable before and after. It is refused while a slice
  of the group is neither merged nor dropped, and lists those slices. Only
  the owner reopens a released group or closes a group with no slices.
  Publishing (npm, GitHub) stays outside the project. Agents with the right
  to plan the project keep groups with `update_project` and `releases`;
  `next_slice` takes the ready slices of the open groups first and names the
  group, `read_project` lists the groups, usage adds up per group, and a
  `project_changed` subscription hears `release_closed`. A project that
  moves takes its groups along.
- **Pipelines: Agent edits keep agents may run** is a second switch under
  **Agents may run**, off by default, and only you set it, in the browser.
  When on, saves by agents with an edit grant for this pipeline, including
  its maintainer, keep agents may run. Saves through a paired relay still
  turn it off. A kept save gives no card, and the agent's answer says
  `agentsMayRunKept` with the new revision; `list_pipelines` and
  `read_pipeline` show the switch as `agentEditsKeep`.
- **Pipelines:** when an agent's change turns **Agents may run** off, the
  agent's answer says so (`agentsMayRunOff`), and your Inbox gets one card
  naming the pipeline, the agent and the new revision, with **Turn on
  again** and **Show diff**. A newer change replaces the open card; turning
  the switch on, or deleting the pipeline, closes it. The card shows
  every agent change since the switch went off. **Turn on again** leaves a
  pipeline off that changed after the card was raised, or that calls one
  that did.
- **Codex: web search and sub-agents switchable.** Settings → Tools' **Codex**
  and **OpenAI API · Codex engine** columns switch web search and sub-agents
  besides shell commands and file edits. Codex starts without them when
  off; a change restarts Codex, which resumes the chat.
- **Codex (ChatGPT plan): its own install row.** The Codex tab of Settings →
  Providers installs Codex itself (**Install**, with the log, **Retry** and
  **Reinstall**); it is the same install as OpenAI API chats'. Before, the
  sign-in failed until Codex was installed on the OpenAI API tab.

### Changed

- **Codex (ChatGPT plan) at the plan's limit:** a turn ChatGPT refuses at
  the usage limit is paused, not failed, as a Claude turn at the Claude
  usage limit is: a note in the chat, the pause banner with **Resume now**
  and **Cancel**, and a follow-up held until the reset. At the 5-hour limit
  the turn carries on by itself after the reset; at the weekly limit, or
  when no reading named the reset, it waits for **Resume now**.
- **Codex (ChatGPT plan) naming:** its chats say **Codex**, not "Codex
  engine" or "OpenAI API"; OpenAI API chats name the **OpenAI API · Codex
  engine**.
- **Codex (ChatGPT plan) sign-in:** the Codex tab says that ChatGPT refuses
  a sign-in with a code until **Device code sign-in** is on in ChatGPT →
  Settings → Security, links there, and says so again if ChatGPT refuses.
- **DeepSeek web searches:** DeepSeek stopped billing the web searches the
  model triggers on 2026-11-18 (04:00 UTC). The DeepSeek card still counts
  them but prices only those between 2026-10-31 16:00 UTC and then. The
  upgrade takes the search cost booked from 2026-11-19 on off the days and
  the totals; 2026-11-18 keeps what it booked.
- **Gemini (Google AI plan) usage:** **Check quota now** shows the count
  left for a count-based quota bucket, which newer agy builds report without
  a share; the line beside the button says the check sends Google
  telemetry; a failed check's *Why:* line ends with the refusal's code when
  agy was refused before it started.

### Fixed

- **Codex usage on a stop mid-turn:** a Codex worker stopped in the middle of
  a turn now books the calls the turn had already made. Codex usage is
  booked when a session ends normally, not on a relay stop (see Known
  issues).
- **Gemini (Google AI plan):** **Refresh** in 🤗 Select Models says *not
  signed in* for a signed-out Gemini plan, not *unknown error*.
- **Gemini (Google AI plan):** the *Why:* text's path scrub keeps the prose
  after a path, hides a name with two spaces whole, and leaves a `/command`
  in prose as it is.
- **New Chat:** a slow Claude Cloud repository list is no longer dropped
  when the folder lookup answers first; the suggestions show without a
  refresh.

### Upgrade notes

- **Four database migrations, 0082 to 0085; the schema goes to 85.** 0082
  adds the MCP server registry and a session's MCP switches, 0083 takes the
  DeepSeek search cost booked after 2026-11-18 off, 0084 adds release groups
  and 0085 the pipeline switch **Agent edits keep agents may run**. Take a
  backup before the first start: with backups on, the relay first writes a
  copy of the database named for the version it replaces
  (`oar-<version>-<date and time>-pre-update.db`); if backups are off, run
  `oar backup` before the update. Rolling back to an older build works only
  by restoring that backup, never by running the old build on the new
  database (see Downgrade notes).
- **Nothing new is on by default:** no MCP server is registered or on,
  **Agent edits keep agents may run** is off, and no project has a release
  group.
- **Coming from 0.9.48 or older,** the 0.9.49 upgrade notes apply as well.

### Downgrade notes

Rolling back to an older build works only by restoring the backup taken
before the first start, never by running the old build on the new database:
an older build reads the schema stamp, does not start on schema 85, stops
with exit code 78 and `DB_SCHEMA_NEWER`, and changes nothing. Restore the
backup as [Restore a database backup](docs/troubleshooting.md#restore-a-database-backup)
says, then start the older build. Everything since that backup is not in it.

### Known issues

- **MCP servers:** Copilot, Codex, OpenAI API (Codex engine) and Cursor
  sessions cannot use MCP servers. In 0.9.50 only http servers were served
  and pipeline steps got none; 0.9.51 serves local (stdio)
  and legacy SSE servers too and lets pipeline steps name theirs.
- **MCP servers: a turn longer than its gateway token.** A session's gateway
  token lasts at least 12 hours from the start of a turn, unless the CLI is
  still busy with background work when the turn starts. In the wired
  sessions other than Gemini (Google AI plan) and Grok, a turn that outlives
  its token (no turn ceiling set, or a long wait on a question) keeps
  running, but its calls to registered MCP servers then fail with "A valid
  gateway token is needed. If it has expired, the session's next turn renews
  it."; the next turn restarts the CLI with a fresh token.
- **MCP servers:** a server of your own in the host's `.mcp.json` with the
  same name as a registered one clashes with it.
- **Codex usage on a relay stop:** Codex usage is booked when a session ends
  normally, not on a relay stop: when the relay stops a Codex worker by
  force, the calls of the turn it was in may go unbooked.
- The 0.9.49 known issues apply otherwise, except the two plan-mode issues
  in Codex and OpenAI API chats (no OS sandbox, programs named in a
  repository's git config): 0.9.51 fixes them.

## [0.9.49] — 2026-12-27

Highlights: four new providers. **Codex** runs OpenAI's Codex on your own
ChatGPT plan, with no API key, and a usage card shows the plan's limits.
**OpenAI API** chats now run on OpenAI's
own Codex engine, which OAR installs and checks, and which never sees your
key. **Gemini (Google AI plan)** runs Google's `agy` CLI on your own
Plus, Pro or Ultra plan, with a usage card, a quota check on a click and a
pause when the plan's limit is hit. **Gemini API** runs Claude Code on
Google's Gemini models with an AI Studio key. Pipelines can name a
**maintainer**, a session that looks after a run when a step is held or
stalls, and that answers the new `maintainer_gate`. A slice's commit-check
warning can be dismissed with a note. A git checkout now installs with pnpm;
installs from npm do not change. One database migration: going back to
0.9.48 means restoring the backup made before the update. Read the Known
issues before you use plan mode in Codex or OpenAI API chats.

### Added

- **Codex (ChatGPT plan):** **Codex** in New Chat runs OpenAI's Codex on the
  relay host on your own ChatGPT plan: no API key, and its usage counts
  against the plan's 5-hour and weekly limits. Sign in under Settings →
  Providers → Codex with **Sign in with ChatGPT**: a code and a link to open
  on any device, a phone included. The sign-in stays in one private folder
  of the relay, and signing out deletes it. **Codex chats in New Chat** there
  switches the chats on and off, and **🤗 Select Models → Codex** picks the
  models of your account. It runs the same Codex build as OpenAI API chats
  (Linux x64 and Windows x64, checked before every start), with the same
  chat features and plan mode; Settings → Tools has a **Codex** column for
  shell commands and file edits. See the Known issues for plan mode.
- **OpenAI API (Codex engine):** **OpenAI API** in New Chat starts a chat on
  Codex 0.174.0 (`codex app-server`) with the OpenAI key saved in Settings →
  Providers → OpenAI API (switch **OpenAI API chats in New Chat** on there).
  Turning that switch on installs Codex (Linux x64 and Windows x64; other platforms say why not);
  saving the key alone downloads nothing,
  and OAR checks its sha256 and version before every start. Codex never gets
  the key: its calls to OpenAI go through OAR, which adds the key and books
  each call's estimated cost for the chat. Steering, **Stop**, `/compact`,
  model and effort, image attachments, the four relay modes, `relay_tool`
  and `preview` work as in other chats; commands Codex leaves running and
  sub-agents it starts are rows in the background task panel, and their late
  results come back to the chat. Plan mode lets Codex run only reading
  commands from a fixed list and declines every file change; ask, agent and
  autopilot run without per-call questions, as a Claude chat in agent mode
  does. Settings → Tools has a **OpenAI API · Codex engine** column for shell commands
  and file edits. See the Known issues for plan mode and cost.
- **OpenAI API (Claude Code engine):** Claude Code on OpenAI's models with
  the same key, through a bridge in the chat's worker, in a folded **Claude
  Code engine (beta)** group of the OpenAI API tab. New chats of it are
  offered only with **Also offer the Claude Code engine in New Chat (beta)**
  (`openai_bridge_chats`, off by default).
- **Gemini (Google AI plan):** a new provider that runs Google's `agy` CLI
  over ACP on the relay host, on your own Plus, Pro or Ultra plan (Settings →
  Providers → Gemini → Google AI plan (agy)). You install agy yourself with
  Google's installer; OAR does not ship or download it, and runs only builds
  on its list, checked by exact version and checksum before every start
  (this release: agy 1.6.4 on Linux x64 and Windows x64). Sign in from the
  panel, a phone included: open Google's link, paste the code back. agy keeps
  its sign-in in a private folder of the relay or the system keyring, and OAR
  never reads it. Chats run with agy's telemetry off, and models Google
  allows only with telemetry on are left out. Chats get streaming, mid-turn
  steering, **Stop**, resume after restarts, the four relay modes,
  `/compact`, `relay_tool` and `preview`; attachments go as file paths for
  now. A **Gemini plan** tab in Check Usage shows the tokens for today, this
  month and all time, with charts by day, and the context fill; **Check quota
  now** reads the plan's quota once per click. A turn that hits what looks
  like the plan limit pauses the chat until you press **Resume now**.
- **Gemini API:** Claude Code on Google's Gemini models with a Gemini API key
  from Google AI Studio (Settings → Providers → Gemini → API key, switch it
  on there), through a bridge in the chat's worker. The key stays in the
  relay and the worker; Claude Code and its shells never see it, and only a
  key of AI Studio's shape is saved or sent. Chats get Claude Code's tools,
  modes, question cards, steering and background tasks, Gemini's reasoning
  carried across turns, web search as Google Search, cost levers (sub-agents
  on Gemini 3.5 Flash-Lite, compaction at 250,000 tokens by default), and
  each turn's estimated cost on a Gemini card in Check Usage. Google's Gen AI
  SDK is downloaded when you switch the provider on.
- **🤗 Select Models** has tabs for Codex, Gemini (Google AI plan), Gemini
  API, OpenAI API (Claude Code engine) and OpenAI API (Codex engine): each chooses which
  of its models New Chat offers, and the composer too except for the Google
  AI plan; every model is on until you save a choice.
- Check Usage has a **Codex** card for Codex on your ChatGPT plan: the
  5-hour and weekly limits as used and left, when each resets, your plan,
  credits when the plan has a balance, and **Check now**. Opening the tab
  reads the limits when the last reading is more than 5 minutes old; Codex
  chats update them as they run. Signing out hides the card, and another
  account's figures are dropped.
- **Pipeline maintainer:** a pipeline can name a `maintainer:`, a session
  that looks after it when a step is held (a failure or a route loop) or
  stalls, and that may edit and run this pipeline only. It is temporary (a
  new session per case), spawned (one the pipeline keeps) or permanent (one
  of your sessions), with `stalled_minutes`, `give_up_minutes` and
  `max_cases_per_run`. Each problem opens a case for the maintainer and holds
  back your card; when the maintainer gives up or runs out of time, the card
  comes to you with its note. Your own save allows a maintainer at once; an
  agent's choice of one waits for your **Allow** in the Inbox. A stalled step
  gets a card with **Keep waiting**, **Cancel step** and **Stop run**. The
  run view lists the cases, and `read_run` and `read_pipeline` show them.
- Pipelines: a `maintainer_gate` segment, a gate the pipeline's maintainer
  answers instead of you, with the same options, routes and outputs as an
  `owner_gate`. You can still answer it yourself from the run view.
- Pipelines: `finally: <segment>` in the header names a cleanup segment
  that still runs, once, when a run is cancelled or stopped, with the outputs
  there are so far; a missing required input skips it, and its failure does
  not hold the run. The run still ends cancelled or stopped, with the
  cleanup's outcome in its error. A run that ends on its own runs it where
  the graph puts it, as before.
- Projects: the owner can dismiss a commit-check warning on a slice, or mark
  it confirmed, with a note (**Dismiss…** beside the warning). The warning
  leaves the page, the Inbox and the warning events for that commit; a new
  commit or another kind of warning brings it back, and **Undo** takes the
  dismissal back. `read_project` shows the slice's `dismissedWarnings`.
- **Developers:** `pnpm run smoke:relay` boots a throwaway relay from the
  checkout and checks each provider end to end through its HTTP API;
  `DEVELOPING.md` says how.
- **Thoughts in OpenAI API, Gemini API and Gemini plan chats:** the model's
  reasoning shows as thoughts, and the context settings modal can hide them
  (**Thinking text**). OpenAI sends reasoning summaries to verified
  organizations only: when it refuses them for a key, OAR sends the call
  again without one, says so once in the chat, and asks that key for no
  summaries from then on.

### Changed

- **Developers:** a git checkout now installs with pnpm 11.29.1 (`pnpm
  install --frozen-lockfile`, from `pnpm-lock.yaml`), and its scripts run as
  `pnpm test`, `pnpm start` and so on; `package-lock.json` is gone and
  refused. npm stays for the agent SDK pins and for packing the release.
  Installs from npm do not change (see Upgrade notes).
- On Windows, agent SDK installs, `oar update` and `oar uninstall` use the
  npm that comes with the Node running OAR, started directly, instead of
  whichever `npm.cmd` comes first on PATH, so they work whatever folder OAR
  runs from. An npm you upgraded globally is no longer used for them; a Node
  without its bundled npm falls back to `npm.cmd` by full path.
- OpenAI's model list (the key test and Select Models) no longer follows an
  HTTP redirect from the base URL, so the key is never sent to another
  address: if your base URL redirects, set the address it redirects to.
- The npm package's CHANGELOG.md holds the newest ten releases and a link to
  the full history on GitHub; the repository keeps the full file. The
  package is about 380 KB smaller.
- `docs/security.md` is rewritten. It starts with how to report a
  vulnerability (privately, through GitHub's private vulnerability
  reporting; only the latest release gets fixes), then covers sign-in and
  tokens, files, credentials, agents and their rights, remote relays, each
  provider's keys and boundaries (the new ones included), pipelines,
  install and supply chain, logs and telemetry.
- **Settings → Providers → OpenAI is now OpenAI API,** in this order: the
  key with **Test key** and **Refresh models**; **OpenAI image and text
  models in New Chat** (the Copilot-key models and OpenAI Image); the Codex
  agent with its own switch, **OpenAI API chats in New Chat (Codex engine)**;
  the monthly spend cap with its own **Save cap**; and the folded **Claude
  Code engine (beta)** group. Every switch says on the line under it what it
  costs. OpenAI API chats now have a switch of their own: until you use it,
  it follows the Claude Code engine's switch, so nothing that ran before
  stops.
- The provider tabs in Check Usage, Settings → Providers, Select Models and
  New Chat are now in A to Z order by name. Copilot's tab is still the one Settings
  opens on while Copilot is on.
- The pipeline canvas looks new: each segment type has its own icon and
  colour (light and dark), zoom goes out to 10 % so **Fit** shows a large
  pipeline whole, and zoomed out the lines get thinner and the titles
  larger. A run shows the path it took bright and the rest pale, with a
  mark on each succeeded, failed and held step.
- A card shows on the pipeline canvas when you rest the mouse on a segment
  (or focus it, or tap it on a touch screen): its name, type, what it runs
  on, its inputs with where they are wired from, its outputs and problems,
  and in a run its step's state, attempt and times.
- The pipeline canvas opens in a window of its own (the ⧉ button by the
  zoom buttons) for a second screen. Edits there go to the editor's tab,
  which checks and saves them, and the editor's changes show there; with
  the editor's tab closed it shows the saved revision, read-only. A run's
  canvas opens the same way. On a phone the ⛶ button shows the canvas
  over the whole screen.
- A run in the Runs tab has buttons to pause, resume, stop or cancel it and
  to retry the failed step it holds for; stop and cancel ask first.
- **Developers:** the npm pack guard's ceilings are the 0.9.49 package's
  size plus a few: 1175 entries (1053 in 0.9.48) and 18,343,177 bytes
  unpacked (17 MiB in 0.9.48).

### Fixed

- Check Usage's **OpenAI API** card left out OpenAI API chats: it counted only
  Claude Code engine chats. It now counts both on the one key, today and
  this month, with each engine's share and its Tokens sections
  (**OpenAI API · Codex engine**, **OpenAI API · Claude Code engine (beta)**). It shows as
  soon as the key is set ($0.00, and the cap if one is set, until the first
  turn), from any chat, not only from an OpenAI API chat, and says it is
  switched off only when neither engine's switch is on.
- OpenAI API chats booked only a few of their model calls: OAR counted a call
  when OpenAI's answer stream ended, but Codex hangs up as soon as it has
  read the answer, so most calls were never counted. Their tokens and cost
  were far too low in the chat, in Check Usage and in the month's total.
  Every call is now counted as its answer arrives, and a booking the relay
  did not take is sent again.
- OpenAI API chats and Claude Code engine chats had no spend cap. Settings →
  OpenAI API now has a **monthly spend cap** in US dollars for both together:
  once this month's booked cost reaches it, OAR refuses their calls to
  OpenAI, with an error that says so, until the 1st of the next month.
  Empty means no cap. If OAR cannot read the month's cost, it refuses the
  call too. Check Usage's **OpenAI API** card shows the cap.
- Claude Cloud chats could fail to start on installed relays since 0.9.32:
  their worker stopped at once because it loaded the Claude Agent SDK, which
  Claude Cloud does not use.
- Pipelines: the check now reports a `{{ inputs.<port> }}` placeholder that
  the segment's `inputs:` do not map (`placeholder_unmapped`), in the prompt,
  the placeholder fields and the executor's cwd of every segment type. Before,
  such a pipeline showed no problems and its step failed at run time. A
  placeholder that cannot be filled at run time now holds the run at once,
  without a retry, a send-back or a skip (`failure: { skip: true }`), so it
  no longer spends the step's retries and send-backs on work that cannot fix
  it.
- A pipeline's check step could not book a slice as verified, and its
  maintainer could not book it as merged: the project refused with *the
  line is unknown*, because the session a step runs in was made by the
  pipeline engine, not by a conversation. On this relay a step session's
  line now goes on at the session that started its run, or ends at the
  engine when no session did (a schedule, a hook, an event, a start by
  hand), so a check step can verify what another step implemented. The
  implement step, the sessions it started, and the steps of a run that the
  implementing session started are still refused, and no conversation can
  take the engine's id. A kept (`spawned`) step session counts only the
  starters of the runs it serves now, so it no longer fails as *the line is
  unknown* once it has served runs of eight or more starters; it still
  cannot verify a slice it implemented itself. A step that failed with a
  note but without findings (such as a refused booking) now hands that note
  to the next attempt as feedback, where it used to arrive as none.
- Pipelines: a gate's card and a maintainer gate's case now show the gate's
  whole section with its placeholders filled, not only its first line. A
  section too long for the card is cut with a line that says so.
- Pipelines: `read_run` with `view: compact` now shows each step's error
  code and its message, clipped at 300 characters, and the route a step
  took, so a failed step's reason no longer needs the full view.
- Pipelines: a run that waits only on a gate (an `owner_gate` card, a
  `maintainer_gate` case, or a `wait_control` step waiting on its switch) no
  longer takes one of the pipeline's `parallel` slots, so runs waiting for a
  decision do not block the queue. The next queued run starts as soon as a
  run reaches such a gate; an answered gate or a flipped switch goes on at
  once and counts again.

### Upgrade notes

- **Pipelines:** an active pipeline whose `{{ inputs.<port> }}` placeholder
  its segment does not map now shows a `placeholder_unmapped` problem and
  starts no new runs until the port is mapped under that segment's `inputs:`
  (for a pipeline input `base`: `base: inputs.base`).

- **One database migration, 0081;** the schema version is 81. It adds the
  pipeline maintainer's cases table and a column for its Allow, and changes
  no data. With backups on, the relay first writes a copy of the database
  named for 0.9.48 (`oar-0.9.48-<date and time>-pre-update.db`); it is what
  going back to 0.9.48 takes (see Downgrade notes). If backups are off, run
  `oar backup` before the update.
- **Nothing new is on by default:** Codex, OpenAI API, Gemini (Google AI
  plan) and Gemini API stay off until you switch them on with their key or
  sign-in, and new Claude Code engine chats need `openai_bridge_chats`.
  The Codex engine, the OpenAI SDK and Google's Gen AI SDK are downloaded into the
  agent SDK folder only when a switch that needs them goes on; a saved key
  alone downloads nothing.
- **Installs from npm see no change:** the installers, `npm install -g
  @oar-sh/oar`, **Update** and `oar update` use npm as before, and the
  package still ships an `npm-shrinkwrap.json`. 0.9.48's **Update** button
  and `oar update` install 0.9.49.
- **From a git checkout:** after `git pull`, delete the npm-made
  `node_modules` once and run `pnpm install --frozen-lockfile`;
  `DEVELOPING.md` says how to get pnpm 11.29.1.
- **Coming from 0.9.47 or older,** the 0.9.48 upgrade notes apply as well.

### Downgrade notes

Going back to 0.9.48 is possible: `oar update --to 0.9.48` or `npm install
-g @oar-sh/oar@0.9.48` (in a git checkout: `git checkout v0.9.48`, `npm ci`,
then a relay restart). 0.9.48 reads the schema stamp: on the database 0.9.49
has run on (schema 81) it does not start, stops with exit code 78 and
`DB_SCHEMA_NEWER`, and changes nothing. So restore the backup the relay
wrote before 0.9.49 first ran, `oar-0.9.48-<date and time>-pre-update.db`
(from a git checkout the name ends in `-pre-update-<7 hex>.db`), as
[Restore a database backup](docs/troubleshooting.md#restore-a-database-backup)
says, then start 0.9.48. Everything since that backup is not in it. What
else changes:

- **No Codex, OpenAI API, Gemini (Google AI plan) or Gemini API:** 0.9.48 does
  not know these providers, and their chats do not go on there.
- **No pipeline maintainer and no `maintainer_gate`:** held and stalled
  steps come to you as cards.
- **No dismissed commit-check warnings.**
- **Going back to 0.9.47 or older,** the 0.9.48 downgrade notes apply as
  well.

### Known issues

- **Plan mode in Codex and OpenAI API chats is enforced by OAR's command
  allow-list, not by the OS sandbox,** until 0.9.50: a command OAR accepts may run outside Codex's
  sandbox. **On Windows, and on Linux hosts without a working OS sandbox (no
  user namespaces), plan mode declines every shell command.**
- **In that plan mode, a repository's own git config can run programs**
  (fixed in 0.9.50): a git read OAR allows (`git log`, `diff`, `show`,
  `grep`, `blame` and so on) follows the repository's config, where entries
  such as `core.fsmonitor`, a clean or process filter, a diff driver's
  `textconv` or `diff.external` name programs to run. Use plan mode on
  repositories you trust, or check their `.git/config` first.
- The OpenAI spend cap counts the cost OAR books, an estimate from the usage
  OpenAI reports; calls already running when the cap is reached finish, so
  the month can end a little over it. Models OAR has no price for count
  nothing toward it.
- New **Claude Code engine** chats need the `openai_bridge_chats`
  feature, off by default.
- Gemini (Google AI plan): **Check quota now** runs `agy usage`, which sends
  Google telemetry; agy has no switch to turn that off, so OAR runs it only
  on your click. agy is installed by you; OAR checks its version and hash
  before every start.
- Gemini (Google AI plan): attachments reach agy as file paths, not images;
  there are no question cards; commands agy runs in the background are not
  in OAR's task panel.
- Tool selection: Grok's own built-in tools and Cursor's skills cannot be
  switched; a Cursor sub-agent keeps its own tools unless sub-agents are
  off too.
- Grok's own sub-agents have no Stop in the background-tasks panel: Grok
  offers no way to stop a single sub-agent.
- Safe folders apply to sessions that run Claude Code only (Claude, Claude
  API, DeepSeek, Gemini API and the OpenAI API Claude Code engine); Copilot,
  Codex, Cursor, Grok, OpenAI API (Codex engine) and Gemini (Google AI plan) sessions
  raise no Safety
  check card.
- On a phone, the ⋮ menu buttons and a milestone's funnel and fold-all
  button on a project's page are smaller (38 px wide, 24 px high) than the
  page's other 44 px touch targets.

## [0.9.48] — 2026-12-25

Highlights: sessions that never rest move to new code too. After an
update, a session that is always busy gets its worker replaced between two
turns, with the same conversation, settings, subscriptions and schedules.
**Stop idle session workers after** (off by default) frees the memory of
sessions nobody has used for hours; **Keep awake** exempts a session. A
project slice can name its own target branch for its commit checks. Two new
relay events, `session_idle_stopped` and `bot_message_received`, can start
pipelines and reach subscribed agents. The pipeline canvas gets another
compact layout with each press of **Arrange**, and **Arrange+** places the
segments so that the lines between them run clear. relay_tool `notify` now
reaches sessions started through tmux on Linux, and Grok sessions. Two
database migrations: going back to 0.9.47 means restoring the backup made
before the update.

### Added

- Settings → General: **Stop idle session workers after** (1 to 24 hours,
  **Never** by default) stops the worker of a session that has been idle
  that long, to free memory. The session stays and wakes on its next
  message. **Keep awake** in a session's 🧠 settings exempts it (agents set
  it with relay_tool `update_session` `keepAwake`), and it stays on when the
  session is compacted. Sessions that watch others or get relay schedules
  are never stopped. A ☀ in the session list marks a session kept awake.
- Relay event `session_idle_stopped`, raised when the relay stops an idle
  session's worker, never for a stop by hand, an archive or a crash. It
  carries `sessionId`, `title`, `provider`, `model`, `cwd`, `projectId`,
  `sliceId`, `idleMinutes` and `stoppedAt`. A pipeline's `event` trigger can
  start on it, and a relay_tool subscription that names it gets it.
- Relay event `bot_message_received`: a message or button press from a
  linked Telegram chat raises it. Agents subscribe to it by name, and a
  pipeline's `event` trigger can start on it, filtered by `bot` and session.
  The message still reaches its session as before.
- Projects: a slice can name its own target branch (`target_branch` on
  relay_tool `update_slice` and in `slices.add`). Its verified and merged
  commit checks, their re-checks and the drift watch then run against that
  branch instead of the project's, so work meant to stay on another branch
  can be verified. Changing it withdraws a verification waiting on the
  owner. A project's home relay older than 0.9.48 refuses the field, and
  **Check again** says when an older relay checked the project's branch
  instead of the slice's, storing nothing.
- Pipelines canvas: **Arrange+** beside **Arrange** takes more room and
  places the segments so that the lines between them can run as plain
  curves, with no segment in the way. Each press tries another placement,
  never one where more lines have to go round than now. Some lines may
  still have to go round a segment, for example where segments are wired in
  a circle or there are very many of them.

### Changed

- After an update, a session that is always busy moves to the new code
  too: its worker is replaced a few seconds after a turn ends, or within
  about 10 seconds when the next message already waits, never during a
  turn, a question, a background task or a compaction. A message sent
  meanwhile waits for the new worker and is delivered once. Timers a
  session set inside Claude Code itself (CronCreate, ScheduleWakeup) end
  with that restart, as they already do when an idle session stops; relay
  schedules are kept. relay_tool `list_sessions` and `read_session` show
  what an outdated worker still waits for (`worker.hold`), and the relay log
  has one `[worker-recycle]` line per replacement.
- Pipelines canvas: every press of **Arrange** gives another compact layout
  in columns.
- **Developers:** the npm pack guard's entry ceiling is 1053 (1041 in
  0.9.47), and its unpacked ceiling is 17 MiB (16.5 MiB in 0.9.47).

### Fixed

- relay_tool `notify` now reaches agents whenever Telegram is set up on the
  relay: sessions started on Linux through tmux, and Grok sessions, did not
  get it before.
- Sessions started on Linux through tmux always run with their own tool
  settings and pipeline step access, never with those of a session started
  earlier on the same machine.

### Upgrade notes

- **Two database migrations, 0079 and 0080;** the schema version is 80.
  They add columns and change no data: a slice's own target branch
  (`project_slices.target_branch`, empty for every existing slice, which
  keeps the project's target) and **Keep awake**
  (`conversations.keep_awake`, off for every existing session). With
  backups on, the relay first writes a copy of the database named for
  0.9.47 (`oar-0.9.47-<date and time>-pre-update.db`); it is what going
  back to 0.9.47 takes (see Downgrade notes). If backups are off, run
  `oar backup` before the update.
- **The first update to 0.9.48 restarts busy sessions' workers** between
  two turns once they run the old code. Timers set with Claude Code's own
  CronCreate or ScheduleWakeup end then; use relay schedules for anything
  that must outlive a restart.
- **No default changes for what you have:** **Stop idle session workers
  after** starts at **Never**, so no worker is stopped until you choose a
  time.
- **Paired relays:** a slice target set through a home relay older than
  0.9.48 is refused; update the home relay first.
- **No new packages.** The root `package.json` and `package-lock.json`
  change only their version. 0.9.47's **Update** button and `oar update`
  install 0.9.48 as before.
- **Coming from 0.9.46 or older,** the 0.9.47 upgrade notes apply as well.

### Downgrade notes

Going back to 0.9.47 is possible: `oar update --to 0.9.47` or `npm install
-g @oar-sh/oar@0.9.47` (in a git checkout: `git checkout v0.9.47`, `npm ci`,
then a relay restart). 0.9.47 reads the schema stamp: on the database
0.9.48 has run on (schema 80) it does not start, stops with exit code 78 and
`DB_SCHEMA_NEWER`, and changes nothing. So restore the backup the relay
wrote before 0.9.48 first ran, `oar-0.9.47-<date and time>-pre-update.db`
(from a git checkout the name ends in `-pre-update-<7 hex>.db`), as
[Restore a database backup](docs/troubleshooting.md#restore-a-database-backup)
says, then start 0.9.47. Everything since that backup is not in it: new
sessions and messages, project, slice and pipeline changes. What else
changes:

- **No idle stop and no Keep awake:** every worker runs until it stops by
  itself, as in 0.9.47.
- **Slices check against the project's target branch** again.
- **No `session_idle_stopped` or `bot_message_received` events:** pipelines
  with such a trigger do not start, and subscriptions to them get nothing.
- **A busy session keeps its old worker** after an update until it rests.
- **No Arrange+** on the pipeline canvas.
- **Going back to 0.9.46 or older,** the 0.9.47 downgrade notes apply as
  well.

### Known issues

- Tool selection: Grok's own built-in tools and Cursor's skills cannot be
  switched; a Cursor sub-agent keeps its own tools unless sub-agents are
  off too.
- Grok's own sub-agents have no Stop in the background-tasks panel: Grok
  offers no way to stop a single sub-agent.
- Safe folders apply to Claude, Claude API and DeepSeek sessions only;
  Copilot, Cursor and Grok sessions raise no Safety check card.
- On a phone, the ⋮ menu buttons and a milestone's funnel and fold-all
  button on a project's page are smaller (38 px wide, 24 px high) than the
  page's other 44 px touch targets.

## [0.9.47] — 2026-12-24

Highlights: agents prompt sessions only through relay_tool. A direct prompt
with an agent token is refused; relay_tool `send`, with its loop guard,
limits, ask-mode card and model check, is the way. For your own scripts on
the relay host, Settings → Security → **Direct prompts from host scripts**
(off by default) lets the CLI token prompt a session directly. An agent token
also changes only its own session and the ones it started. Telegram bots
get a link mode **Agent decides**, and agents get relay_tool `notify` to
write to you there; replies arrive formatted, and a card answered in OAR
updates its Telegram message. Secrets get a description each. Pipelines get
`failure: { skip: true }`, so one failed step no longer has to hold a run,
and the editor lays a pipeline out with **Arrange** and routes its lines
around the cards. A
message sent right after a chat reopens is no longer lost, a relay that
froze for a moment no longer calls its live workers offline, and a stuck app
update no longer holds the app's start screen. Two database migrations:
going back to 0.9.46 means restoring the backup made before the update.

### Added

- Settings → Security: **Direct prompts from host scripts**, off by
  default. With it on, a script on the relay host that uses the CLI token
  (`oar agent-token`) can prompt a session with `POST /api/message`, without
  relay_tool. Such a prompt skips the loop guard, the hop and rate limits,
  the ask-mode card and the model check. It is queued as the session stands:
  it cannot change the model, effort, mode, billing or archive state (409
  `HOST_SCRIPT_SEND_CHANGE`, `HOST_SCRIPT_SEND_ARCHIVED`, and nothing is
  stored). A session's own agent token stays refused. Only you can turn it
  on or off, and it applies from the next send. While it is on, any process
  that can run `oar agent-token` can use it, an agent with a shell included.
- Pipelines: `failure: { skip: true }`. A step that failed and has no
  retries left ends as *skipped after failure* instead of holding the run.
  It keeps its error, and its outputs are left out. Steps that need them are
  skipped, an input marked `required: false` runs without the value, and the
  rest of the run goes on. It cannot be combined with `then`. Some failures
  still hold the run, such as a cancel, a stopped child, a restart loss or
  a limit. The run's
  head, `read_run` and `run_pipeline` with `wait_seconds` count such steps
  (`skippedAfterFailure`); a fan-out's progress counts its skipped items.
- Pipelines on Windows: a script step finds a Python installed from the
  Microsoft Store. The Store's placeholder, which only opens the Store,
  still counts as not found.
- Telegram bots: a linked session can be set to **Agent decides**, under
  **Linked sessions** on a bot's card in Settings → **Bots** or with **Let
  the agent decide for bot** in the session's row menu. The bot then sends
  the reply and error of a turn you started (or steered) from Telegram,
  urgent cards always, other cards and errors by the bot's **Send to
  Telegram** switches, and what the agent sends with `notify`. **Every
  reply** switches back; every existing link keeps sending everything. Only
  you change it.
- relay_tool `notify`: an agent sends a message (`text`, with
  `urgency: "now"` for *Urgent*) through the bots linked to its own session,
  or its running turn's final reply once at the end (`forward_reply`). A
  reply in Telegram comes back to that session. At most 10 per session in
  an hour; refusals `NO_BOT_LINKED`, `SESSION_ARCHIVED`, `NO_RUNNING_TURN`,
  `NOTIFY_RATE_LIMITED`, `BOT_SEND_FAILED`. Agents see `notify` only on a
  relay with a bot linked to a chat.
- Telegram: final replies, errors and `notify` texts arrive with their
  formatting (bold, italic, strikethrough, code, code blocks, links,
  quotes); headings become a bold line, tables one plain line per row. A
  piece Telegram refuses is sent again as plain text.
- Telegram: a card that went to a bot and is closed in OAR has its message
  edited once, with *Answered in OAR: …*, *Dismissed in OAR* or *Withdrawn by
  the agent*, and its buttons removed.
- Telegram: a plain message that went to the bot's default session while
  another linked session wrote last gets a one-line reply naming the default
  and how to reach the other session (reply to its message, or `/use`).
- Settings → Security → **Secrets**: a description per secret (which bot,
  which platform), plain text up to 200 characters, shown under the name and
  edited in place. `PUT /api/settings/secrets/:name` takes it with the value
  or alone.
- Pipeline editor: **Arrange** lays all segments out anew in columns, from
  the inputs on the left. A pipeline without positions (a new or imported
  text) is arranged when it opens; positions you placed stay until you press
  **Arrange**. Lines on the canvas and in the run view keep clear of the
  cards: a soft curve where that fits, else at right angles around them,
  straight into the card for the last stretch, with shared stretches spread
  apart and labels off the lines. In very large or crowded layouts some
  lines may still cross a card; **Arrange** fixes it.

### Changed

- Agents prompt a session only through relay_tool `send`. A direct
  `POST /api/message` with an agent token, and a billing switch with a
  message, answer 403 `AUTH_RELAY_TOOL_REQUIRED` before anything is stored,
  switched, unarchived or uploaded. This holds for every session, the
  agent's own included, and for the CLI token while **Direct prompts from
  host scripts** is off.
- An agent token changes only its own session and the sessions it started.
  On any other session, renaming, the workspace root, the draft, moving into
  or out of a group, compacting, archiving, pins and stopping a turn, a
  sub-agent or a background task answer 403 and change nothing. A `cd …`
  message to another session is refused the same way.
  `AUTH_RELAY_TOOL_REQUIRED` names the relay_tool action that does it under
  the rule for agents (`update_session`, `archive`, `stop`, or `send` with
  `provider`); the rest is yours (`AUTH_PERSON_REQUIRED`). A worker reports
  its native session id for its own conversation only.
- Import a project: the import is refused only when Settings → **Tools**
  switches `relay_tool` off for the import's provider, and the refusal names
  the column to change (OpenAI sessions follow the Global column). Before,
  it asked you to switch on Agent sessions, which an import does not need.
- Settings: section titles are in the OAR amber.
- **Developers:** the npm pack guard's entry ceiling is 1041 (1027 in
  0.9.46); the 16.5 MiB unpacked ceiling is unchanged.

### Fixed

- A relay that was frozen for a moment (a busy or suspended host) no longer
  calls its live workers offline or stuck. After the relay itself stalls,
  workers get 30 seconds of grace before their silence counts (at most
  5 minutes for a series of stalls).
- A stuck app update no longer holds the start screen: the app starts after
  about 15 seconds.
- Model, mode, effort and billing picks: a pick made while a chat loads wins
  over the older answer, and a refused pick goes back to the relay's value,
  in the pickers too. **Apply tool defaults** no longer sends one read per
  chat.
- New Chat: the composer takes the new chat's model, mode and effort at
  once, so a Send before its history loads carries the chat's own. On a slow
  relay the dialog closes only once the new chat owns the composer, so text
  you type is no longer wiped and a Send no longer starts a second chat. A
  new chat that does not load shows the relay's reason and keeps your text.
- Chats: a message sent while a chat opens or reopens keeps its bubble and
  reaches the relay; only a refusal by the relay drops it. A sent message
  takes its place by the time the relay stored it, so paging on from a later
  reply leaves no gap.
- Inbox: **Open** on a question while the page is still starting keeps that
  session open, with 📓 at the question. A blocking question's automatic
  open no longer replaces the session a link opened.
- Storage hold bar: it makes room at the top, so the header buttons stay
  below it and clickable. Settings, the Context panel, the file viewer, the
  sub-agent viewer, the task console, the worker log and the repository
  browser open below it; on a phone the list no longer gets a second gap,
  and New Chat keeps its own height.
- A storage hold names the disk that is short of room: the data folder's,
  or the one its `tmp/` leads to.
- Windows: the relay's own helper programs (git, gh, npm, installs, Claude's
  model discovery, the Copilot clients, the worker list's PowerShell) work
  in the system TEMP folder again, not in the data folder's `tmp/`.
- Settings → **Tools**: the **Apply** buttons grow with their wrapped
  labels, and in a session's **🧰 Tools** tab a changed tool's dot sits right
  after its name. The selected Settings tab stays in view when a tab's dot
  comes or goes.
- Inbox: a held answer that the other relay refused (**Lost**) is told once,
  in the first browser that sees it, no longer once in each browser.
- Projects: a dropped milestone lands right next to its target also past a
  hidden closed milestone; a new milestone that a filter would hide shows,
  with the focus on it; moving a project in the Projects list leaves the
  hidden ones in their places again.
- Pipelines: a pipeline script renamed to a name that is not allowed is
  refused before the card, here and on a paired relay. In the editor, a
  conflict keeps its banner when another revision came in while your write
  was on its way.
- Pipelines: after a relay restart, a script step's next attempt follows in
  a moment, not after 30 seconds.
- A billing refusal for a send with no text no longer says it kept anything
  in the draft.
- Running now (a project's page): a session that waits on a running
  background task after its turn no longer reads as idle. It counts as
  working and reads *working: waiting on* with the task's description. A
  task whose description is its command line shows only its kind, so no
  command shows on the page or on a paired relay.

### Upgrade notes

- **Two database migrations, 0077 and 0078;** the schema version is 78.
  They add columns and change no data: a description per secret
  (`relay_secrets.description`), the link mode (`bot_session_links.mode`,
  *all* for every existing link) and the channel a message came from
  (`messages.via`). With backups on, the relay first writes a copy of the
  database named for 0.9.46 (`oar-0.9.46-<date and time>-pre-update.db`);
  it is what going back to 0.9.46 takes (see Downgrade notes). If backups
  are off, run `oar backup` before the update.
- **`notify` shows in a session only after its worker restarts once a bot
  is linked.** A session whose worker started before a bot was linked to a
  chat does not offer it until its next start.
- **Scripts or agents that prompt with `POST /api/message` and an agent
  token now get 403 `AUTH_RELAY_TOOL_REQUIRED`.** Use relay_tool `send`
  (`POST /api/remote-relays/tool` with `"action": "send"`), or, for your own
  scripts with `oar agent-token`, turn on **Direct prompts from host
  scripts**. Agents that renamed, moved or archived other sessions directly
  use relay_tool `update_session` and `archive`.
- **No default changes for what you have:** **Direct prompts from host
  scripts** starts off, every bot link keeps sending every reply, and no
  pipeline skips a failed step unless it says `failure: { skip: true }`.
- **Paired relays:** a relay still on 0.9.46 counts a 0.9.47 peer's session
  that waits on a background task as active, so its stale-work warning can
  come late; this ends once both run 0.9.47.
- **No new packages.** The root `package.json` and `package-lock.json`
  change only their version. 0.9.46's **Update** button and `oar update`
  install 0.9.47 as before.
- **Coming from 0.9.45 or older,** the 0.9.46 upgrade notes apply as well.

### Downgrade notes

Going back to 0.9.46 is possible: `oar update --to 0.9.46` or `npm install
-g @oar-sh/oar@0.9.46` (in a git checkout: `git checkout v0.9.46`, `npm ci`,
then a relay restart). 0.9.46 reads the schema stamp: on the database
0.9.47 has run on (schema 78) it does not start, stops with exit code 78 and
`DB_SCHEMA_NEWER`, and changes nothing. So restore the backup the relay
wrote before 0.9.47 first ran, `oar-0.9.46-<date and time>-pre-update.db`
(from a git checkout the name ends in `-pre-update-<7 hex>.db`), as
[Restore a database backup](docs/troubleshooting.md#restore-a-database-backup)
says, then start 0.9.46. Everything since that backup is not in it: new
sessions and messages, secrets set or described, links and their modes,
project and pipeline changes. What else changes:

- **Agent tokens prompt sessions directly again** with `POST /api/message`,
  and change other sessions' title, group, folder and the rest as in 0.9.46.
  The **Direct prompts from host scripts** switch is not read; its value
  stays.
- **`failure: { skip: true }` is unknown to 0.9.46,** which counts it as an
  unknown property, a problem: such a pipeline is not usable there until
  you take the key out.
- **Running now** shows a session that waits on a background task as idle
  again.
- **Telegram bots send everything again** from every linked session, with
  no formatting, and leave a card's message as it was when it closes in OAR.
  Agents have no `notify`.
- **Secrets have no descriptions.**
- **Going back to 0.9.45 or older,** the 0.9.46 downgrade notes apply as
  well.

### Known issues

- Tool selection: Grok's own built-in tools and Cursor's skills cannot be
  switched; a Cursor sub-agent keeps its own tools unless sub-agents are
  off too.
- Grok's own sub-agents have no Stop in the background-tasks panel: Grok
  offers no way to stop a single sub-agent.
- Safe folders apply to Claude, Claude API and DeepSeek sessions only;
  Copilot, Cursor and Grok sessions raise no Safety check card.
- On a phone, the ⋮ menu buttons and a milestone's funnel and fold-all button on a project's page are smaller (38 px wide, 24 px high) than the page's other 44 px touch targets.

## [0.9.46] — 2026-12-23

Highlights: a relay that keeps going when its disk does not. When the disk
with the database fills up or stops taking writes, the relay goes on hold
with a red bar instead of crashing, and resumes by itself once there is room
again. A prompt no longer runs twice when the relay cannot save its answer,
and relay events and late replies survive a failed write. The database now
records which version wrote it: an older OAR refuses to start on it
(`DB_SCHEMA_NEWER`, exit code 78), and an `oar` that does not match the
relay says so before it does anything. Settings → **Tools** chooses which
tools new sessions get, on every provider, and the 🧠 modal's **🧰 Tools**
tab switches them for one session. **Safe folders** let a delete inside folders you list run
without the Safety check card. Pipelines get an `audio` segment and an
**Agents may run and control** switch; the file browser uploads files;
Grok's own sub-agents show in the turn bubble; Claude Opus 5.6 and Claude
Sonnet 5.6 can be picked.
Pipelines also keep their own scripts, written in the editor's new
**Scripts** tab or by agents, with a history for each.
Four database migrations, 0073–0076, run at the first start.

### Added

- Tool selection in the browser: Settings → **Tools** sets which tools
  new sessions get (OAR's `relay_tool` and `preview`, and the kinds of the
  CLI's built-in tools), globally and per provider, with **Set all sessions
  to default**; each provider tab says what a new session gets; the 🧠
  modal's new **🧰 Tools** tab switches one session's tools, and the
  composer's label shows **🧰 N off** when any is off.
- Agents set a session's tools with `tools` on `create_session` and
  `update_session`, never above the target relay's defaults (403
  `TOOL_ABOVE_DEFAULT`, and nothing changes); a key the provider cannot
  switch is named in `toolsIgnored`. `relay_info` lists `toolKeys`, a paired
  relay on an older OAR takes the call without `tools` and answers
  `toolsWarning`, and `list_sessions` and `read_session` show `tools` and
  `toolsSetBy`, the agent's session that set them.
- `read_project {slice}` reads one slice (its version, state, notes, links,
  dependencies with their key and state, claimer and warnings) with the
  project's head and the slice's milestone, instead of the whole project
  (404 `PROJECT_SLICE_NOT_FOUND` for an unknown one); the compact view shows
  each slice's version. A slice's `PROJECT_CONFLICT` carries the slice as it
  is now in `details.slice` and says to retry with its version.
- Settings → Security: **Safe folders**. In a folder you list, a delete
  (rm, rmdir, Remove-Item) that Claude Code asks you to approve runs without
  the Safety check card, when every path it names is a full path below the
  folder. Every other Safety check keeps its card. Claude, Claude API and
  DeepSeek sessions only.
- Projects: the list has an order of your own. Drag a row (a long press
  on a phone), use its **⋮** (Move to top, up, down, to the bottom) or
  Alt+↑/↓; **Order: Manual / A–Z / Z–A** in the toolbar sorts by name
  instead. Kept in this browser, per relay; new projects join at the bottom.
- Projects: slices and milestones also drag while a milestone's funnel or the page search shows only part of a list; the row lands right next to the one you drop it at, and the rows left out keep their order.
- Projects: **Add milestone** is in the project page's pinned bar (a **+** on a phone), and Settings → General → **Projects** chooses whether new milestones and new slices go to the bottom (as before) or the top of their list, for the page, agents and pipelines alike.
- Pipelines: **Agents may run and control**, a switch on a pipeline's
  page, off by default. With it on, agents on this relay, and agents of
  paired relays with *prompt* or *full* permission, run that pipeline and
  control its runs without a card. Changes still ask for an edit grant. Only
  the owner sets it, in the browser; an agent's change to the pipeline, or
  to a pipeline it calls, turns it off, and the page shows which session and
  when. The page notes when the pipeline has script segments.
  `list_pipelines` and `read_pipeline` show it as `agentsMayRun`.
- Pipelines: a pipeline keeps its own scripts. The editor's new **Scripts**
  tab lists them with the steps that use them, edits them with colours by
  file ending, keeps a history of each with diffs and revert, and holds
  deleted ones under **Deleted** with **Restore**. A script step names one
  with `script:` instead of `command:`, with its `args` and a `program`:
  Automatic (by the ending), Python, Bash, Node.js, PowerShell, Windows
  batch, or your own command line. A run takes each script's newest
  revision when it starts and keeps it through retries and restarts, and
  the runs it calls on the same relay take theirs as they were at that
  start; a change counts from the next run.
  The code is never filled with placeholders: values come in as arguments,
  the step's inputs file or the environment. With cmd, an argument holding
  `& | < > ^ % ! "` or a line break is refused rather than quoted. A
  pipeline's scripts run on its own relay only (to run one elsewhere, call
  a pipeline there). Agents read and write them with `read_pipeline` and
  `update_pipeline` with `script`, on the pipeline's edit grant, whose card
  names the script; they cannot restore a deleted script or empty one's
  code, and a paired relay needs 0.9.46 or later for it. `script-programs`
  is no longer free as a pipeline key.
- Grok: the sub-agents Grok starts itself show as sub-agent runs in the
  turn bubble and as rows in the background-tasks panel. A background
  sub-agent's row stays after the turn ends until the sub-agent finishes;
  its console and its run in the sub-agent viewer then hold the final
  output, and its end comes as a notice like other background tasks.
  Waiting for sub-agents reads as "Waiting for N sub-agents" in the
  activity. These rows have no Stop: Grok offers no way to stop a single
  sub-agent.
- File browser: **💾 Upload** puts files into the open folder, from a file
  picker or dropped from the desktop, in the repository, on the drives and in
  the session folder. An existing name asks Replace or Skip per file; a folder
  is never replaced. Up to 512 MB per file; a proxy or tunnel in front of
  the relay may allow less. A replaced file keeps its mode, and errors from
  the disk read in plain words.
- Pipelines: an `audio` segment speaks its prompt with OpenAI's Realtime
  API and hands the clip on as a WAV file (or raw PCM): `model` (default
  `gpt-realtime-2.1-mini`, the model OpenAI names in place of its speech
  endpoint's models, which shut down on 2027-01-06), `voice`,
  `instructions` (tone, emotion, pace) and `speed` (0.25 to 1.5, default 1;
  1.1 is a little faster). A `transcript` text port
  gets what the model says it spoke; OpenAI warns the speech may not match
  the text word for word. One voice per step; a dialogue is a fanout plus a
  script that joins the clips. Each clip is booked at the usage OpenAI
  reports, against its own daily cap next to the image cap (**Daily audio
  cap (USD)**, USD 2 by default, with **Allow past the cap for today** and
  the day's *Today USD x of y* line), and an `audio_per_run` limit holds a
  run with the same card as `images_per_run`. A run's counters add up its
  audio: `audio: { clips, seconds, usd }`. A step stopped by the daily cap
  fails with the cap's words, worded for a step, and its failure policy
  applies (by default the failed step's card). No music: the Realtime API
  makes speech only.
- Pipelines: files are recognised by their bytes as MP3, AAC, OGG, FLAC,
  WAV, WebM/Matroska and plain text (valid UTF-8 without a NUL byte), so
  audio ports with a `mime` limit no longer fail with `file_unmeasured`. The
  length of WAV, FLAC, MP3, OGG and WebM files is read from their headers,
  and `maxSeconds` is checked against it instead of the claimed length.
- When the disk with the relay's database (or the disk its `tmp/` leads to,
  when that is a link or junction) has less than 512 MB free or stops
  taking writes, the relay goes on hold instead of crashing: it refuses new prompts, new
  sessions, uploads and pipeline starts (503 `RELAY_STORAGE_HOLD`), keeps
  reading, answering cards and stopping turns, and resumes by itself after two
  test writes in a row pass with 1 GiB free (or after one passing test write
  from `POST /api/relay/storage-hold/check`). `/api/status` shows `storageHold`.
- A relay on hold shows a red bar on every page with **Check now and
  resume**, then a short green *Relay resumed* note; it sends a push
  notification on hold (at most one every 15 minutes) and one on its
  resume, agents can subscribe to the `storage_hold` event (on paired relays
  too), and `relay_info` and `list_relays` show `storageHold`.
- The database records which schema version wrote it, and `/api/status`
  shows it as `schemaVersion`. An older OAR now refuses to start on a
  database a newer OAR has written. It changes nothing in that database and
  stops with exit code 78 and `DB_SCHEMA_NEWER`. Start the newer OAR, or
  restore a backup.
- `oar` checks its version against the running relay, or else the
  database, before every command. An `oar` older than the relay's or the
  database's schema refuses `start`, `restart`, `update`, `backup`, `setup`,
  `service`, `autostart`, `uninstall`, `build-native` and `sdk` with exit code
  78 and `CLI_VERSION_MISMATCH`, naming both versions and where this `oar`
  lives; other commands warn. A newer `oar` refuses `start` beside an older
  running relay (`--force` starts anyway) and restarts or updates it as
  before. `oar status` also shows both versions, a relay that holds its lock
  but does not answer (exit code 4, with its process, how long ago it started
  and its console log), and a relay on hold. It starts nothing and changes
  no file.

### Changed

- A session's tool selection is enforced by the relay: a session with the
  relay_tool or the preview tool switched off is refused (403
  `TOOL_DISABLED`) when it calls `/api/remote-relays/tool` or
  `/api/previews` with its agent token. The owner's calls are not affected.
- Claude, Claude API and DeepSeek sessions apply their tool selection: OAR tools and built-in tool
  categories that are off are left out of the CLI, which restarts once (resuming) when the selection changes.
- Copilot, Cursor and Grok sessions apply their tool selection too: OAR tools that are off are left out (Grok's OAR MCP server lists only the ones on), Copilot excludes the built-in tools of the kinds that are off and refuses their requests, Cursor takes them out of the agent's toolset (its sub-agents keep their own unless sub-agents are off too; its image generation counts as edit files), and a change applies from the next turn on the same session; Grok's own tools and Cursor's skills cannot be switched.
- The docs say what the tool selection enforces and what it leaves open ([Configuration](docs/configuration.md), [Security](docs/security.md#what-agent-tokens-do-not-close)): it is a selection, not a sandbox.
- Claude: the Claude Agent SDK is 0.3.354 (was 0.3.319), with Claude Code
  2.1.354. Claude's model discovery (at start, in the background check and
  with **Refresh** in **🤗 Select Models**) now finds Claude Opus 5.6 and
  Claude Sonnet 5.6, with the effort levels Claude Code reports for them;
  the 5.5 models stay. The relay downloads the new SDK when it starts. In
  its lock, five of the SDK's dependencies move to newer patch or minor
  releases.
- DeepSeek and Claude API chats also pin `CLAUDE_CODE_USE_GATEWAY_AUTH` and
  `CLAUDE_CODE_RUNNER_MODEL_SOCKET`, two names Claude Code 2.1.354 reads, so
  a chat folder's settings cannot send their requests elsewhere with them.
- DeepSeek and Claude API chats also pin `CLAUDE_CODE_HOST_GATEWAY`,
  `CLAUDE_CODE_HOST_GATEWAY_KEY_HELPER`, `CLAUDE_CODE_HOST_ROUTES_TO_PROVIDER`
  and `CLAUDE_CODE_DISABLE_EARLY_KEY_GUARD`; a Claude session records the
  permission mode Claude Code answers when the relay mode changes.
- Docs: the pipeline guide lists the `controls` and `use` header keys and
  names the scripts checkbox as Settings → Relays shows it; the safe folders
  text warns about junctions inside a folder; the Safety check's list of
  sensitive files follows SDK 0.3.354.
- The relay keeps its database's temporary files in the data folder's
  `tmp/` (on the data folder's disk, also when `oar.db` is a link to another
  one), on Windows, Linux and macOS alike, so a full or switched-off TEMP
  drive no longer makes database writes fail. On Linux and macOS the relay
  sets `SQLITE_TMPDIR` for this before it first opens a database (over one
  you set yourself, for the relay only).
  Sessions, pipeline scripts and the tools they start keep using your own
  TEMP folder.
- **Developers:** the npm pack guard's entry ceiling is 1027 (984 in
  0.9.45); the 16.5 MiB unpacked ceiling is unchanged.

### Fixed

- An agent can no longer change a session's mode, model, effort, auto-compact
  window or thinking through the route the composer uses, which skipped the
  owner's Allow. It gets 403 `AUTH_RELAY_TOOL_REQUIRED` and uses relay_tool
  `update_session`, where the rule for agents applies.
- Relay events and late replies are no longer lost when a disk write fails:
  the event is written together with the turn's end, a failed delivery is
  tried again (from 30 s, up to every 10 min), and a watcher whose wake-up
  failed gets it again. Delivered events are kept 7 days, undelivered ones
  30 days, then dropped with a note. A prompt whose worker stopped after a
  tool had started is not run again; it fails with "may have run partly",
  so you decide whether to send it again.
- Windows: while the relay runs, no other process can delete or move its
  lock file, so an older `oar` left on the PATH can no longer start a second
  relay beside it. To remove the lock by hand, stop the relay first.
- A prompt no longer runs twice when the relay cannot save its answer (a
  restart, a full disk). The agent keeps the finished answer and sends it
  again until the relay takes it; before, the prompt went back into the
  queue and ran a second time. A background task's follow-up turn waits up
  to 30 minutes for a relay that is away, instead of being dropped after a
  few seconds.
- OpenAI daily caps: a positive image or audio cap below USD 0.01 is
  refused. It was rounded to 0, which means no cap.
- OpenAI errors no longer show any part of the API key. OpenAI's wrong-key
  answer quotes the key masked, with its prefix and last characters; that
  quote is cut, as is any longer piece of the saved key, from image turns,
  audio steps and the model list on save.
- Settings → Providers → OpenAI no longer calls a saved key configured as
  if it worked. It reads *saved, not tested yet* until a real call, then
  the result of the last one: the model list, an image turn or an audio
  step, with its error when it failed. A new key or base URL is untested
  again.
- File browser on Windows: new folders, renames and uploads also refuse the
  names Windows reserves for the console (`CONIN$`, `CONOUT$`) and the
  ports written with superscript digits (`COM¹`, `LPT²`, …).
- Grok: a background sub-agent no longer stays "running" in the
  background-tasks panel and in its reply card after it finished. Its end
  is also read from the answer of the call that waits for it, when that
  answer comes retitled and without the tool's name. A row the reply's card
  saw end ends too, and closing the Grok agent ends the sub-agents still
  open.
- Pipelines on Windows: a relay that crashes while a script step is still
  being launched no longer starts a second copy of that script after the
  restart. The step's process id is stored as soon as it is spawned, so the
  restart knows the old copy and does not run the step beside it.

### Upgrade notes

- **Four database migrations, 0073–0076, run at the first start.** 0073
  adds the table for the pipelines' **Agents may run and control** switch
  (a pipeline without a row has it off); 0074 adds two columns to the queue
  for when a turn and its first tool started, a counter to the relay
  events and an index; 0075 adds a session's tool selection (empty for
  every session from before: all its tools stay on). They add tables and
  columns and change no data.
  0076 adds the tables for a pipeline's own scripts and their revisions
  (`pipeline_scripts`, `pipeline_script_revisions`) and the column
  `pipeline_runs.scripts_json` (empty for every run from before).
- **The database is stamped with its schema version** (76 for 0.9.46) at
  every start. From now on an OAR older than the database's schema refuses
  to start on it with exit code 78 and `DB_SCHEMA_NEWER`, and changes
  nothing in it. 0.9.45 and older do not read the stamp, so going back to
  them still works (see Downgrade notes); going back from a later version
  that adds migrations to 0.9.46 means restoring a backup made before that
  version first ran.
- **Back up before you upgrade.** With backups on, the relay writes a copy
  of the database before a new version first runs, named for the version
  that ran before (`oar-0.9.45-<date and time>-pre-update.db` in the backup
  folder). If backups are off, or
  you want one of your own, run `oar backup` before the update.
- **An older `oar` beside this relay now refuses** the commands that run
  the relay or write its data, with exit code 78 and `CLI_VERSION_MISMATCH`
  (only 0.9.46 and newer check; an `oar` of 0.9.45 or older does not). Right
  after `npm install -g`, a new `oar` beside the old relay that still runs
  refuses only `start`; `oar restart` or `oar update` moves the relay to
  the new version as before. If you find an old global `oar` or an old
  checkout on `PATH`, see *Another oar on this machine* in
  [Troubleshooting](docs/troubleshooting.md#another-oar-on-this-machine).
- **The database's temporary files move to `tmp/` in the data folder**, on
  the database's own disk. That disk needs the room; a system TEMP drive no
  longer does. Files an earlier run left there are removed at the start.
- **The relay downloads Claude Agent SDK 0.3.354 at its first start,** as
  it does for every SDK bump.
- **No default changes for what you have:** every tool stays on for every
  session and in the defaults, the list of safe folders starts empty,
  **Agents may run and control** starts off on every pipeline, and the new
  daily audio cap is USD 2.
- **Paired relays:** a paired relay's `storage_hold` events and its
  `storageHold` field come only from a relay on 0.9.46, and an agent reads
  or writes a pipeline's own scripts there only when that relay runs 0.9.46
  or later (409 `REMOTE_RELAY_UNSUPPORTED` before, and nothing is sent).
- **No new packages.** The root `package.json` and `package-lock.json`
  change only their version. 0.9.45's **Update** button and `oar update`
  install 0.9.46 as before.
- **Coming from 0.9.44 or older,** the 0.9.45 upgrade notes apply as well.

### Downgrade notes

Going back to 0.9.45 is possible: `oar update --to 0.9.45` or `npm install
-g @oar-sh/oar@0.9.45` (in a git checkout: `git checkout v0.9.45`, `npm ci`,
then a relay restart). 0.9.45 does not read the schema stamp and starts on
the database as it is; the 0.9.46 migrations only added tables, columns and
an index, which 0.9.45 does not read. Like any start on a database another
version ran last, it first writes a backup of it (with backups on), named
for 0.9.46. What changes:

- **Every session runs with every tool again.** The tool selections of
  sessions and the defaults stay in the database; back on 0.9.46 they apply
  again.
- **Pipelines ask for a grant again.** The **Agents may run and control**
  switches are not read by 0.9.45; their values stay.
- **Safe folders are not read;** every delete Claude Code asks about gets
  its Safety check card again. The list stays for 0.9.46.
- **No storage hold:** a full disk makes writes fail as before 0.9.46, and
  the database's temporary files go to the system TEMP folder again.
- **A turn whose worker stopped after a tool had started is run again** on
  recovery, as before 0.9.46, instead of failing with "may have run
  partly".
- **Pipelines with an `audio` segment do not run on 0.9.45,** which does
  not know that segment type; the daily audio cap and its spend stay in the
  database.
- **A pipeline's own scripts are not read by 0.9.45:** a `script` step that
  names one of them (`script: <name>`) fails as a step without `command`.
  The scripts and their revisions stay in the database for 0.9.46.
- **Your `oar` stops checking versions,** since 0.9.45's `oar` has no check.
- **Going back to 0.9.44 or older,** the 0.9.45 downgrade notes apply as
  well.

### Known issues

- Tool selection: Grok's own built-in tools and Cursor's skills cannot be
  switched; a Cursor sub-agent keeps its own tools unless sub-agents are
  off too.
- Grok's own sub-agents have no Stop in the background-tasks panel: Grok
  offers no way to stop a single sub-agent.
- Safe folders apply to Claude, Claude API and DeepSeek sessions only;
  Copilot, Cursor and Grok sessions raise no Safety check card.
- On a phone, the ⋮ menu buttons and a milestone's funnel and fold-all button on a project's page are smaller (38 px wide, 24 px high) than the page's other 44 px touch targets.
- In a desktop browser, a message sent right after you reopen a chat can, rarely, neither show in the chat nor reach the relay. If your message does not show, send it again.

## [0.9.45] — 2026-12-19

Highlights: pipelines. A pipeline is a saved series of steps (agent,
check, script and image steps, gates, fan-outs and calls to other
pipelines) that the relay runs on its own, here or on a paired relay, with
typed ports that carry text, values and files from step to step. A run
starts with **Run…**, from an agent, on a schedule, from a webhook or on a
relay event, and switches on the relay, which all start off, can hold or steer it. Agents
build and run them with `relay_tool`; the user's Allow card gives a
session a run grant or an edit grant per pipeline. Steps that need the GPU
wait in one queue per relay. The run viewer lists a pipeline's runs and
draws each one on the canvas with its steps' state, detail, log and the
runs it called. See [Pipelines](docs/pipelines.md). A paired relay's
project page opens here, and a session group can be attached to a paired
relay's project. Message search runs in a worker thread, so a long search
no longer holds up the relay. A Claude, Claude API or DeepSeek chat with
no model of its own runs on the saved model preference, and is refused
when there is none.
Nine database migrations, 0061–0064, 0066–0068, 0070 and 0072, run at the
first start.

### Added

- **🔀 Pipelines.** **🔀 Pipelines** in the header (or the **︙** menu) lists the relay's pipelines and opens the editor. A pipeline is a text file with a header (inputs, outputs, executor, run settings, limits, triggers, switches) and segments: `agent`, `check`, `owner_gate`, `branch`, `http`, `fanout` and `join`, `script`, `image`, `pipeline`, `resources`, `pick` and `wait_control`. Ports are typed (text, numbers, JSON, files, images and lists of them) and checked when you save; a pipeline with problems can be saved as a draft but not made active. Every save is a revision with its diff, and **Revert to revision N** brings an older one back. See [Pipelines](docs/pipelines.md).
- **The pipeline editor.** Five tabs: **Canvas** (segments as a graph, wires drawn from port to port, a properties panel beside it), **Text** (the file, checked as you type, each problem on its line), **History**, **Triggers** and **Runs**. Each palette entry has a small icon, and on a phone the palette is one row that scrolls sideways. Every segment type and property has a short description in the panel. The **Executor** box picks provider, model, effort and mode from lists (the same provider, model and effort lists as New Chat); picking a provider clears a model or effort it does not offer, and a value from the file that the lists lack stays, marked as not available. **Run…** opens a form for the run's inputs. A phone held upright shows pipelines read-only (**Run…** and the switches still work) and says to turn it sideways: a phone in landscape can create and edit.
- **The Runs tab shows what a run did.** It lists the pipeline's runs (state, how it started, when, how long, revision, why it holds or failed). An open run is drawn on the canvas as the revision it runs, with each step's state and attempt; a step's detail shows its inputs and outputs, error, the feedback for its next try, the paired relay it ran on, **Open session**, and for a script the last 80 lines of its log, followed while it runs. A step whose agent's results did not fit its outputs reads *refused N×* with the problems. A run that calls or is called shows its call tree and links its parent and child runs. The Pipelines list shows each pipeline's last run, how many runs wait, and *queue full (N)* when the queue is full. `?pipeline=<key>&run=<run id>` opens a run.
- **Switches.** A pipeline can declare on/off switches (`controls:` in its header). Every switch starts off, a renamed one too, until someone turns it on; a `default:` in the file does not turn it on. Their values live on the relay, so a flip makes no new revision but is kept in the pipeline's history. They show under a pipeline's row in the list and under its title in the editor; a tap flips one without opening the pipeline, and a refusal puts it back with a note. The editor's **Controls** section adds, renames and removes them. A step reads one as `controls.<key>` when it starts, and a `wait_control` segment holds the run until a switch has the value it waits for. Agents flip them with `control_run {pipeline, controls}`.
- **`resources` and `pick` segments.** A resources step reads what this relay has free now (memory, CPUs, the 1-minute load, free disk at a path, the GPU slot and its queue) and can check minimums, with `enough` and `why` as outputs. A pick chooses one of several candidates (every input optional, so it is where branches meet again) by a `where` condition, `order_by` and `prefer`, and still succeeds with `none` when nothing is left.
- **Steps and calls on paired relays.** A script step with `relay:` runs on a paired relay; that needs permission *full* both ways, and that relay's owner turns on **run pipeline scripts** for this relay in **⚙️ Settings → Relays**. Agent and check steps can use an executor there. A `pipeline` segment with `relay:` runs a pipeline of a paired relay as a child run and takes its outputs; its holds and cards stay on that relay. Call depth and cycles count across relays. A cancel that relay cannot take now is sent once it answers again, also after a restart here, for up to 24 hours.
- **`offline: skip` and relay conditions.** A script or `pipeline` step with `relay:` and `offline: skip` (only these two take `offline:`) ends as skipped, with no retry, hold or card, when that relay gives no answer at the start or stops answering while it runs; outputs a run reads from such a step are left out instead of failing the run. A branch rule (or a pick's `where`) can be `relay <name> online` or `relay <name> offline`.
- **Agents run pipelines with `relay_tool`.** The actions are `list_pipelines`, `read_pipeline`, `update_pipeline`, `run_pipeline`, `read_run`, `control_run` and `step_result`. `run_pipeline` takes `wait_seconds` and answers as soon as the run ends (with its outputs), holds on a card (*held*, with its cards) or holds without one (*paused*, with why); only when the wait runs out first does it answer *queued* or *running*. A pipeline's `use:` line, one sentence on when to run it and with which inputs, shows in `list_pipelines` and `read_pipeline` (the **Use** field in the editor). `subscribe` takes `pipeline_changed` and `pipeline_step_changed`. Creating a pipeline needs the agent right **Create pipelines** (**⚙️ Settings → Relays → Agent rights**); linking a pipeline to a project needs the right to plan slices.
- A pipeline's Allow card asks for a run grant when an agent only runs or controls a pipeline: it covers run_pipeline and control_run and leaves the pipeline and its script commands as they are; an edit grant still covers runs too.
- An agent's save of a pipeline that calls other pipelines (a create, a change, a revert or only a new state) needs the saving session's grant to run each of them; without one the Allow card for that pipeline is shown. A paired relay's save that adds a call is refused with PIPELINE_GRANT_REQUIRED, naming the pipeline. An agent's save that calls a key with no pipeline on the relay is refused with PIPELINE_UNUSABLE (problem `call_missing`), a draft too.
- **A pill names the pipeline a session works for.** While a session holds a step of a run that has not ended, its row in the list shows the pipeline (with *+N* for more) and its header shows it first among its chips; a tap opens that run.
- **Image steps.** An `image` segment sends its prompt and up to 4 input images to an image session and gives the pictures it made as outputs. `limits: images_per_run` and `image_spend_per_day_usd` cap a pipeline's pictures; a step that would pass one holds the run with a card: allow more for this run, raise the pipeline's limit, or stop the run. Allow and raise count only when answered on this relay's own page. The relay's daily image cap comes first and fails the step without a card. A gate card's detail lists each image input with a link to its file.
- **Triggers.** `triggers:` starts runs on a schedule, from a webhook (each with a secret shown once, and rate limits) or on a relay event such as a slice turning verified, with a guard against a pipeline triggering itself. The **Triggers** tab lists them and the triggers that were ignored. With `run.autostart: false` a run waits for a person's **Start**.
- **Scripts and the GPU queue.** A script segment runs a program without a shell, with a short environment and the step's inputs and outputs as JSON files; a file it names becomes a file ref with the size, type and pixel size the relay measured. On Windows a script and what it started end with its step and with the relay. A script with `needs: [gpu]` waits for the relay's one GPU slot, in order across pipelines and runs, also over a restart.
- **⚙️ Settings → Security → Secrets.** Names and values an http step fills in as `{{ secret.NAME }}` (in its URL, headers and body only). A value is never shown again and is replaced by `[secret NAME]` wherever it would show up. Agents and paired relays cannot set, read or list them. Values are stored in the relay's database as they are, not encrypted.
- **A pipeline can mirror its runs into a project.** With `project:` in its header, each run gets a milestone of its own (`milestone: per_run`, the default) or puts its slices into the open milestone named (`milestone: <key>`), with a slice per segment. An agent or check step's session claims its slice and a succeeded step implements it; the other steps (script, http, image, branch, gates, steps on a paired relay) move their slices as the run. A passing check verifies the slices it reads, and a gate answered with a choice that goes on is verified by the owner who answered it.
- ⚙️ Settings → Security → Pipeline folder (config `pipelineRoot`, `COPILOT_PIPELINE_ROOT` wins): script steps, executor cwds with placeholders and mirror files must lie inside this folder instead of the workspace root, and a relative cwd is read from it; links out of it are refused. Owner only; it applies to steps that start after a change. With it set, a script step whose cwd was inside the workspace root but outside the folder fails with `cwd_refused`, and an agent or check step whose executor cwd has placeholders and lies outside the folder fails with `executor_cwd_refused`; an executor cwd without placeholders is not checked against the folder. Sessions, the file browser and previews keep the workspace root.
- The run view answers a held run: a gate shows its question, details and options (and a field for a typed answer), a failed step shows Retry, Send back and Stop run, the same as its card, and a fan-out item out of retries shows **Retry this item**, **Drop this item and go on** and **Stop run** (agents use `control_run` with `retry_item` or `drop_item` and the item's key); the buttons take the full width on a phone. Answering there closes the card, answering the card updates the run view, and a second answer is refused. Only the relay's user answers here; agents keep `control_run`.
- A run with no session to hold its card (started with Run…, a schedule, a webhook or an event) gets its card in the Inbox as a card of no session (*Not in a session*) when it holds at a gate, a failed step or the 20-jumps stop, answered, dismissed and withdrawn like any other. A hold that waits without a card gets its card when the relay starts, once.
- A gate's choice/note and an http step's status/body are fixed outputs; a pipeline that declares them again shows a port_twice problem on that line until it is removed.
- **A paired relay's project page opens here.** On the Projects page a paired relay's project opens in place instead of only on its home; changes go to its home as the owner's (its history reads *You, from <relay>*), controls the home does not allow are hidden, and the page greys while the home is offline. Rows of a paired relay that does not answer now are greyed (*was working*), and its activity older than 24 hours is hidden. Both relays need 0.9.45.
- **A session group can be attached to a paired relay's project.** The attach picker in the sidebar offers the projects of paired relays on 0.9.45; that relay must be online. The group's line names the project and its relay and opens its page, and the same menu detaches it. A deleted group leaves the projects it was attached to.

### Changed

- **A Claude, Claude API or DeepSeek chat with no model of its own runs on its saved model preference.** A Claude or Claude API send that names no model the chat offers, and a DeepSeek send that names no model, runs on the chat's pinned model, else on its saved preference (an old chat may have only that), and pins it. A chat with neither is refused with 409 `CONVERSATION_MODEL_REQUIRED` and that provider's models, instead of a 400 *Claude model is not configured* (for DeepSeek, *DeepSeek model is not configured*). A DeepSeek send that names a model DeepSeek does not offer is still refused with 400 `DEEPSEEK_MODEL_UNAVAILABLE`. A saved or pinned `auto` counts as no model for these providers, and starting such a chat with `auto` is refused with `MODEL_REQUIRED`. Copilot's `auto` is unchanged.
- **A search that runs past 20 seconds is stopped** with *Search took longer than 20 s and was stopped. Try more specific words.* Searches run one at a time in order.
- **A paired relay's id cannot be empty, `self` or `this`.** A pairing or an inbound-only key naming such an id (in any case) is refused.
- **A relay holds a paired relay's calls to its projects and pipelines to its own permission for that pairing,** whatever the calling relay allows. Reads (`list_projects`, `read_project`, `next_slice`, a project's activity and commit checks, a session's origin, `list_pipelines`, `read_pipeline`, `read_run`) and `step_result` need *read*; `update_slice`, `propose_rule`, a commit check's result, `run_pipeline` and `control_run` need *prompt*; `update_project`, `update_pipeline` and the files of a pipeline run (their size and bytes, for a step on the other relay) need *full*. Moving a project (handing it over and asking how a move stands), releasing claims, the note that a project was reopened and a group's link answer only about the calling relay's own claims, moves, projects and groups, and need no level; a project handed over waits for this relay's owner on a card. A change the owner makes on a paired relay's project page, attaching a group included, needs *prompt*, a level this relay's owner set for that pairing. Below the level the answer is `REMOTE_RELAY_FORBIDDEN`, naming the permission and the level needed, and nothing is read or changed; the calling agent sees it as forbidden by that relay. A pairing stored without a permission keeps *full*, written in at the first start; an unknown one reads as *read*. So a pairing set to *read* or *prompt* here now refuses project changes from that relay that 0.9.44 let through.
- **Developers:** the npm pack guard's ceilings are 984 entries (885 in 0.9.44) and 16.5 MiB unpacked (14.5 MiB in 0.9.44).

### Fixed

- Image steps run in pipelines: a run with one was skipped with `no_handler` (*segment type image cannot run on this relay yet*). The image-limit card's answers (Allow, Raise the pipeline limit, Stop run) are honoured.
- An image step's turn no longer fails with HTTP 403 (*Only the person signed in to this relay can do this*): the relay's own call may read and prompt that step's session, and no other. A run input that is a file of this relay is checked at the run's start on the size, type and pixels the relay reads from the file, so a plain `{relay, path}` no longer fails a `mime` limit there; a claimed type or size never counts.
- An image step whose turn made its picture no longer fails with `image_none` (*the image turn made no image*): the step finds the picture's file in the relay's session-state folder, as the conversation view does. A picture whose file is gone, or a relay whose session-state folder is not known, fails `image_none` with a message that says so.
- **Message search no longer holds up the relay.** It runs in a worker thread on a read-only connection of its own, so a slow search no longer keeps other requests waiting.
- A paired relay left at *no token configured* right after pairing shows online as soon as its key arrives and works, so the first Inbox read reaches it: the call that confirms the key counts as its health check.
- A project moved to a relay whose migration 0049 did not run is refused with 409 `REMOTE_RELAY_UNSUPPORTED` instead of landing there without its card; the sending relay clears the move.

### Upgrade notes

- **Nine database migrations, 0061–0064, 0066–0068, 0070 and 0072, run at the first start.** 0061 adds the pipelines, their revisions and grants; 0062 their runs and steps; 0063 the sessions pipeline steps reuse, a pipeline reference on a session and the GPU queue; 0064 the secret store; 0066 the pipelines' webhooks and a target kind on relay schedules; 0067 the files steps hand on and their copies between relays, and pipeline columns on image bookings; 0068 the groups this relay has attached to paired relays' projects; 0070 a session's tools policy (set only for sessions a pipeline makes); 0072 two tables for the switches: the value each switch was set to, and the log of its flips (a switch with no value there is off). They add tables and columns and change no data.
- **No pipeline folder is set at first,** so script steps run in the workspace root (a relay with neither runs no scripts). Set ⚙️ Settings → Security → Pipeline folder to keep pipeline work in a folder of its own.
- **Paired relays on different versions.** Script steps, calls and `offline: skip` on a paired relay need that relay on 0.9.45, permission *full* both ways and **run pipeline scripts** turned on for this relay; an older one fails the step. A paired relay's project page and attaching a group to its project need it on 0.9.45 too (`PROJECT_HOME_OUTDATED`). An older relay has no pipelines: `relay_tool` pipeline calls to it are refused with 409 `REMOTE_RELAY_UNSUPPORTED`.
- **Pairings below *full* refuse more.** A paired relay's agents can no longer change a project here beyond this relay's permission for that pairing (see Changed). Raise the pairing in ⚙️ Settings → Relays where they need to.
- **Starting a Claude, Claude API or DeepSeek chat on `auto` is refused** with `MODEL_REQUIRED`: `auto` names no model there, so scripts and agents must name one. A start with no model was refused before; `relay_tool`'s `create_session` without a model still takes the calling session's model when that provider offers it, so an agent whose own model is `auto` must name one.
- **No new packages.** The root `package.json` and `package-lock.json` change only their version. 0.9.44's **Update** button and `oar update` install 0.9.45 as before.
- **Coming from 0.9.43 or older,** the 0.9.44 upgrade notes apply as well.

### Downgrade notes

Going back to 0.9.44 is possible: `oar update --to 0.9.44` or `npm install
-g @oar-sh/oar@0.9.44` (in a git checkout: `git checkout v0.9.44`, `npm ci`,
then a relay restart). The 0.9.45 migrations only added tables and
columns, which 0.9.44 does not read: 0.9.44 starts on the database as it
is, without a warning. Like any start on a database another version ran
last, it first writes a backup of it (with backups on), named for 0.9.45:
`oar-0.9.45-<date and time>-pre-update.db`; from a git checkout the name
ends in `-pre-update-<7 hex>.db`, the commit 0.9.45 ran from. What changes:

- **Pipelines are gone from the app and from `relay_tool`;** they and their
  runs stay in the database. Runs that hold or run stop where they are, and
  webhook calls get no answer from a pipeline. Cancel runs you need ended
  before you go back.
- **The pipelines' schedules end.** 0.9.44 ends them. 0.9.45 makes them
  again at its first start. A one-time schedule whose time has passed is
  not made again.
- **Archive the sessions pipelines made with `tools: decision` or `tools:
  false` before going back:** 0.9.44 runs them with the relay's full tool
  set.
- **Open pipeline cards stay in the Inbox.** Answering or dismissing one
  there moves no run on 0.9.44, but back on 0.9.45 that answer is applied
  at the start. Leave the cards open if you want to decide later.
- **Switches (migration 0072) are not read by 0.9.44 or older;** their
  values and flips stay in the database. Back on 0.9.45, each switch has
  the value it had before, and one never set is off.
- **The run pipeline scripts setting of each paired relay is lost.** 0.9.44
  keeps only the pairing fields it knows and drops it when it saves the
  pairings. Back on 0.9.45 it is off for every paired relay, so their
  script steps here fail until you turn it on again in ⚙️ Settings →
  Relays.
- **A paired relay's project page opens only on its home again,** and
  groups attached to a paired relay's project no longer show it.
- **0.9.44 no longer holds a paired relay's project calls to this relay's
  permission for that pairing;** the *full* written into pairings stored
  without a permission stays.
- **A Claude, Claude API or DeepSeek chat with only a saved preference**
  fails its send again until you pick a model.
- **Going back to 0.9.43 or older,** the 0.9.44 downgrade notes apply as
  well.

### Known issues

- On a phone, the ⋮ menu buttons and a milestone's funnel on a project's page are smaller (38 px wide, 24 px high) than the page's other 44 px touch targets.
- In a desktop browser, a message sent right after you reopen a chat can, rarely, neither show in the chat nor reach the relay. If your message does not show, send it again.
- **Import a project** on a relay with no paired relay asks you to switch on Settings → Relays → Agent sessions before it starts, though its session now has `relay_tool` without it. Switch it on to start the import.

## [0.9.44] — 2026-12-17

Highlights: a project shared between paired relays has one home, and
every write goes there or nowhere. A write to a paired relay's project
that does not answer fails at once instead of waiting in a queue, a write
can carry the version it read, a slice another session holds cannot be
claimed, and a session's claims end when it is archived or deleted (with
a few exceptions). The owner can release a claim, and a move is never
cancelled on one side alone. The 🔍 search covers this conversation or
the whole relay, finds "exact phrases", and is faster. The Inbox
keeps an archived session's cards, and Archive asks first. A paired
relay's cards are answered in this Inbox when that relay allows it, and
an answer to a relay that is away is held until it is back. The app
starts when its service worker stalls. `relay_tool` is in every session
on every provider but Claude Cloud.
Two database migrations, 0059 and 0060, run at the first start.

### Added

- **The owner can release a slice's claim.** A slice in progress that a session holds has **Release claim…** in its **⋮** for the relay's owner: it names the session and asks why (optional), the slice goes back to ready, and its history reads "claim released by the owner", with the reason when one is given.
- **A paired relay's projects show their home and whether it is online.** On the Projects page each paired relay's section shows its state (Online, or Offline with when it was last seen), and each of its projects names its home relay and opens there to be edited.
- **Projects with the same key or name on two relays raise one card.** This relay compares its projects with each paired relay's, once per relay, and puts one **Same name** card in its Inbox for all the pairs found, with **Dismiss**. Nothing is moved or merged.
- **Search in one conversation or the whole relay, with "exact phrases".** The 🔍 search has two tabs above its field, **This conversation** and **Whole relay**; the tab used last is kept per browser, and with no conversation open it covers the whole relay. Text in double quotes is an exact phrase. Several words still find the messages that hold every one of them, a word matches the start of a word, and case, umlauts and accents do not matter, as before. `OR`, `NOT` and `NEAR` are plain words. A new search no longer waits for one still running. See [Using the web UI](docs/web-ui.md).
- **Fold all / Unfold all on a project's page.** A button in each milestone's head folds every slice of that milestone, or unfolds them all when all are folded. This browser remembers it, as it does a slice's own fold.
- **The Inbox keeps the cards of an archived session.** Archiving a session no longer cancels its unanswered asks: they leave the Inbox and its count, and **Show cards from archived sessions** (off by default) lists them again, marked as an archived session's, with the cards an archive withdrew (read-only, for about a week). A kept card can still be answered; the archived session is not woken. **Archive** on a session with unanswered cards asks first: keep them, withdraw them, or cancel. An agent that archives a session with `relay_tool` keeps them and is told how many.
- **Cards from a paired relay are answered in this Inbox.** When that relay runs 0.9.44 and lets this one answer them, a paired relay's asks, questions, plan cards and project moves have their buttons here, with **Open there** beside them. Its entry for this relay in Settings → Relays needs **prompt** for those, and **full** for approval cards and Claude Cloud permissions. Approvals and Claude Cloud permissions need **full** set by that relay's owner: where this relay added that one one way, its level there is the default, so they are still answered there, and the card says why. **read** takes no answer. Safety checks, cards with several fields or picks, and cards of an older relay are answered there, as before. An agent cannot answer over the pairing. That relay keeps the single-answer check: a card answered there meanwhile says so, and a repeated answer gets the first result. Each paired relay's heading and cards say whether it is online. See [Agents working together](docs/agents-together.md#the-inbox).
- **An answer to a paired relay that is away is held.** When that relay does not take it within 15 seconds, the card says **Waiting for <relay>, held since …** with **Withdraw**, and the answer goes out in order once that relay is back. One already on its way says **Sending to <relay> now** and can no longer be withdrawn (409 `HELD_ANSWER_SENDING`). A held answer that relay then refuses, because the card was answered there meanwhile for example, is **Lost**: its card says why for a day, and each browser is told once. The session that asked waits until the answer arrives.
- **Settings → Browser link marks a replaced entry and names the copy to share from.** An entry that is not connected, with a later pairing of the same browser name, shows *replaced* with the time of that pairing. Every entry that is not replaced says to share from the copy of the extension with that id. Two connected browsers with the same name are both working, and neither is marked.

### Changed

- **A write to a paired relay's project fails at once when that relay does not answer.** It no longer waits in a queue on this relay: it answers 503 `PROJECT_HOME_OFFLINE` with when that relay was last seen, and nothing is sent or kept. A write that may have gone out answers with outcome unknown and its write id; read the project before you write again. A write during a move answers `PROJECT_MOVING`. Updates an older version queued are still delivered, once each.
- **A project write can carry the version it read.** `update_slice` and the steps of `update_project` take an optional `version`; when the slice, milestone or project changed since, nothing is written and 409 `PROJECT_CONFLICT` says who changed it when, with the current slice for a slice write. A relay on an older OAR cannot check it, so such a write to it is refused here with 409 `PROJECT_HOME_OUTDATED` and nothing is sent.
- **A slice another session holds cannot be claimed, and a session's claims end with it.** A claim of a slice in progress under another session is refused with 409 `PROJECT_CLAIMED`, naming the holder. When a session is archived or deleted, its claims end: on this relay at once, and on a paired relay as soon as that relay answers, however long that takes. Claims on a project that is moving, done or archived stay, and on a paired relay only claims made from 0.9.44 on end.
- **Closing a milestone and changing a project's name or goal stay the owner's on the project's own relay.** An agent of a paired relay is refused with 403 `PROJECT_OWNER_ONLY`, whatever rights its relay granted, before any card is shown or anything is sent.
- **A move from an older relay goes through only when that relay shows it is older.** When the relay a project comes from does not take the move check, **Accept** now imports the project only when that relay's identity shows an OAR from before the check; when it does not answer, the card stays and nothing moves.
- **Cancel move never cancels a move on this relay alone.** Only the other relay's answer ends a move. While that relay cannot be asked (not paired now, or an OAR without the move check), or once its owner pressed **Accept**, the project stays moving; after an hour stuck its page says why it waits and what ends it: pair the relays again, update that relay, or wait for its answer, then **Resolve now** or **Cancel move**. Before, Cancel move could cancel here by force, which left the project on both relays when the other one had taken it.
- **`relay_tool` is in every session, on every provider but Claude Cloud (its sandbox has none, as before).** A session's CLI no longer asks the relay at its start whether to list the tool; the relay judges every call. On a relay with nothing paired and agent sessions off, `list_relays` says so.
- **Message search is faster on a large relay.** A common word no longer makes it read every message it hits: the count and the ranking run inside the search index, and only the page shown is read and marked. Search in one conversation runs the word match once. Equal scores list the newest message first.
- **Apps under a preview's path: the docs and the preview tool say what the proxy does.** The proxy takes the preview's path off before it forwards a request, so a dev server set to expect that path on every request never matches. [Preview servers](docs/preview-servers.md) now gives a build published as a folder (Vite with `base`, a Next.js static export), the Vite and Next.js dev servers behind a small proxy that puts the path back (given in full), and Express with routes at `/`.
- **The relay's runtime file is split into smaller modules** (the session worker's launch and its environment, the queued relay restart and shutdown, the host activity and suspend, the share viewers' presence, the CLI paths' settings and the OpenAI model rebind). No change in behaviour.
- **Developers:** the npm pack guard's entry ceiling is 885 (it was 848 in 0.9.43, and 855 when it was reached).

### Fixed

- **The app starts when its service worker stalls.** A first visit waits at most 15 s for the worker's registration, and the worker installs in the background. A page under an older worker waits at most 15 s in all for the update and the take-over; when that runs out it starts under the older worker with no reload (a newer worker that does not take over within 5 s, or a failed update, still reloads once, as before). Before, one stalled fetch during the worker's install or update kept the start screen up for ever.
- **A plain message to a Telegram bot reaches its session as your own words.** It no longer arrives as an agent's prompt that "could not be checked", with an agent badge on its bubble; the session is told these are the user's words from the linked chat. The reply still reaches the chat.
- **A session whose CLI started while the relay restarted or was busy has `relay_tool`.** Before, the start-time check gave up after 5 s and the session had no `relay_tool` until its CLI was restarted.
- **The 🔍 search stays open when the page reconnects.** A reconnect closed it and dropped what you had typed; now an open search keeps its field and searches again. An emptied field shows the hint instead of the last results.

### Upgrade notes

- **Two database migrations, 0059 and 0060, run at the first start.** 0059 adds `project_claim_releases` (the claims this relay's sessions hold on paired relays' projects, and their release). 0060 adds `relay_held_answers` (answers you gave to a paired relay's cards while it was away) and `relay_answer_receipts` (the answers paired relays delivered here). Neither changes data.
- **Paired relays on different versions.** A write with a `version` to a relay that runs 0.9.43 or older is refused with `PROJECT_HOME_OUTDATED`; leave the version out or update that relay. A claim release for such a relay waits until it runs 0.9.44. Cards of archived sessions show only from paired relays that run 0.9.44.
- **Both relays of a pair need 0.9.44 before cards are answered across them.** Until then each card is answered on its own relay, as before.
- **Answering a paired relay's cards here follows its permission for this relay.** To answer its asks, questions, plan cards and moves from this Inbox, that relay's entry for this relay needs **prompt** or **full**; for approvals and Claude Cloud permissions, **full** set by its owner. With **read**, or where this relay added that one one way, they stay answered there.
- **Telegram prompts stored before this change keep the old badge** (an agent's prompt that could not be checked). Only messages sent after the upgrade show as your own words.
- **Scripts and agents that wrote to a paired relay's project while it was away** got `"status": "queued"` for some writes before; they now get `PROJECT_HOME_OFFLINE` and should try again once that relay answers. Updates 0.9.43 queued before the upgrade are delivered once each, in order, unless they waited 14 days and expired.
- **Cards that an earlier archive cancelled stay cancelled.** Only archives from 0.9.44 on keep a session's cards.
- **No new packages.** The root `package.json` and `package-lock.json` change only their version, and the agent SDK pins are unchanged. 0.9.43's **Update** button and `oar update` install 0.9.44 as before.
- **Coming from 0.9.42 or older,** the 0.9.43 upgrade notes apply as well: migration 0056, Copilot chats without a model, naming a model in scripts, and the Windows launchers rewritten at the first start.

### Downgrade notes

Going back to 0.9.43 is possible: `oar update --to 0.9.43` or `npm install
-g @oar-sh/oar@0.9.43` (in a git checkout: `git checkout v0.9.43`, `npm ci`,
then a relay restart). Migrations 0059 and 0060 only added tables, which
0.9.43 does not read: 0.9.43 starts on the database as it is, without a
warning. What changes:

- **Cards 0.9.44 kept for archived sessions show in the Inbox again** and
  count in its badge, since 0.9.43 lists every unanswered card; answer or
  dismiss them there.
- **Claim releases not yet delivered stay unsent.** The paired relay that
  keeps the project holds those claims; its owner releases them there with
  **Release claim…** once it runs 0.9.44.
- **Cancel move can cancel here by force again** when the other relay
  cannot be asked. Do not use it for a move that relay may have accepted:
  the project would then be on both relays.
- **Some writes to a paired relay's project wait in a queue again** (for
  up to 14 days) while that relay is away, and the paired relays that run 0.9.44 refuse a write with a
  `version` to this relay (`PROJECT_HOME_OUTDATED`).
- **`relay_tool` is decided again when a session's CLI starts**, so a CLI
  that starts while the relay restarts can be without it until it restarts.
- **Answers held for a paired relay are not sent,** and that relay's
  cards are answered there again. Withdraw held answers before going
  back, or answer those cards on their own relay.
- **The start screen waits on the service worker again,** with no time
  limit, as in 0.9.43.
- **The 🔍 search loses its tabs** and searches every conversation.
- **Going back to 0.9.42 or older,** the 0.9.43 downgrade notes apply as
  well: the provider tabs' Default model fields come back, on Windows
  with autostart on, turn autostart off (`oar autostart off`) before you
  go back, and for 0.9.41 or older keep your bot tokens at hand.

### Known issues

- On a phone, the ⋮ menu buttons and a milestone's funnel on a project's page are smaller (24 × 38 px) than the page's other 44 px touch targets.
- In a desktop browser, a message sent right after you reopen a chat can, rarely, neither show in the chat nor reach the relay. If your message does not show, send it again.
- **Import a project** on a relay with no paired relay asks you to switch on Settings → Relays → Agent sessions before it starts, though its session now has `relay_tool` without it. Switch it on to start the import.

## [0.9.43] — 2026-12-15

Highlights: every chat names its model. There is no runtime default model
any more: New Chat, `create_session` and the API start a chat only on a
model they name, the provider tabs lose their Default model fields, and a
one-time step at the first start gives old chats the default they ran on.
On Windows, OAR's autostart launcher starts the relay again after it exits,
and a relay started right after another stopped no longer refuses. One
database migration, 0056, runs at the first start.

### Added

- **On Windows, OAR's autostart launcher starts the relay again after it exits.** The launcher Windows autostart runs (at sign-in from the Startup folder, or at system start from the `oar-relay` scheduled task) now starts the relay again about 2 s after any exit but a clean stop, a stop on purpose or a missing Node, and adds "relay exited with code N; starting it again" to its log (`oar-web-relay.log` at sign-in, `oar-web-relay-launcher.log` at system start). A relay that keeps ending uncleanly within 10 minutes waits longer before each new start: 10 s, 30 s, 1 min, 2 min, then 5 min each time; it never gives up, and a clean end resets the count. There is nothing new to install: autostart is turned on as before (`oar autostart signin` or `boot`, `oar service install`, `oar setup`, or Settings → General), and 0.9.43 brings the launchers OAR wrote earlier up to date at its first start (a hand-edited one is left alone). `oar stop` and `oar restart --now` end the launcher's loop first, so a stopped relay stays stopped. `oar start` has no such loop.
- **The relay's supervisor keeps its own log.** `relay-supervisor.log`, in the logs folder next to `relay-console.log`, names every exit of the relay with its code, signal and uptime, a launch that failed, and the supervisor's own exit with its reason. A broken console pipe no longer stops the relay.

### Changed

- **A new chat starts only on a model it names.** `POST /api/conversation/bootstrap` (and a first `/api/message` that creates a chat) without a model answers 400 `MODEL_REQUIRED` with the models on offer (naming Copilot, Copilot's own models), for every provider; no tab, settings or catalogue model stands in. `relay_tool` `create_session` without a model takes the calling session's model when the target offers it (Claude Cloud and image sessions too), else it is refused: "Name a model: <offered list>. No session was created." New Chat preselects the model last started for that provider in this browser, else the first listed; a provider with no models says "No models — Refresh models". Scripts that left the model out now name one from the list the refusal gives. The **Default model** and model ID fields leave the provider tabs (OpenAI, Claude, Claude API, Claude Cloud, Cursor, DeepSeek, Grok): the settings routes no longer send `model` or `defaultModel` (nor OpenAI's `imageDefaultModel`) and ignore them on save, and a stored default stays in the database unread. Discovery no longer adds that model to a provider's list, and **Select Models** no longer keeps it on. A Copilot model the catalogue does not list is refused for a person as for an agent (`COPILOT_MODEL_UNAVAILABLE`). `relay_info` no longer reports a provider's `defaultModel`; its summary lists the model count and the efforts its models take.
- **A message to an existing chat runs on that chat's model, never on a default.** A message that names no model keeps the chat's own. From the web UI, an old chat with no model of its own takes the model the composer shows: the message carries it. A schedule, a relay event or an agent's `relay_tool` `send` that names no model takes the model the chat's messages last named; with none, it does not run: an agent's send to such a Copilot chat is refused at once (409 `CONVERSATION_MODEL_REQUIRED`, "Choose a model in ⚙ and send again. Nothing was sent."), and a schedule's or a relay event's turn fails with "This conversation has no model of its own, so this turn did not run. Choose a model in ⚙ and send the message again." (`relay.model-required`).
- **Old live chats keep their provider's former default as their own model.** On upgrade, once (migration 0056), a live chat with no model of its own gets the default its provider tab had in effect: the one it last saved, else the one it fell back to without a saved one (a saved id that is not a valid model id counts as none). Archived chats are left as they are, and so are Copilot chats (see Upgrade notes); the relay log counts the chats by provider.
- **Settings → Bots: a bot added without a name takes the one it has in Telegram.** That is the name set in BotFather, before its username. The add form puts the token first; **Name (optional)**, under it, still sets a name of your own. A bot's card has no gap under its name, the token field looks like the other fields, and **Send to Telegram** has no box around it.
- **Clearer relay log lines.** A stale lock the relay takes over names its holder's pid, start time and age ("ended uncleanly"). The `[relay] memory` line every 10 minutes adds external and array-buffer memory, the machine's free and total memory, the longest event-loop delay and, on Windows, the commit charge; while that charge is over 90% of its limit, the line comes every minute.
- **Every process OAR ends is logged first, and the relay never ends itself by mistake.** A `[kill]` line names the process and who asked; ending pid 1 or lower, the relay's own process or its parent is refused and logged. An npm left over from an agent SDK install is ended only when OAR is sure it is that npm.

### Fixed

- **On Windows a relay started right after another stopped no longer refuses with "Relay already running".** A relay whose supervisor was just killed can still answer for a few seconds. At its boot the relay now waits up to 5 s for the lock's holder to end, and takes the lock once it has ("ended after this start waited … ms" in the log). A holder still running after that is refused as before; the message says it waited. The first open of the database likewise tries again for up to 5 s while the old relay still holds its files (`SQLITE_IOERR`, `BUSY`, `LOCKED` or `CANTOPEN`). Other systems do not wait.
- **A compacted session's Telegram bot links follow it.** When a session is compacted, its links to bots, and its place as a bot's default, move to the new session; before, the old, archived session kept them and the bot went quiet.
- **The session menu's bot entries no longer go stale.** An older answer no longer overwrites a newer link, unlink or default change, so the menu no longer offers **Link to bot** right after a link.
- **Provider keys no longer show in discovery warnings or in what a worker sends.** A model-discovery warning after a settings save, the Claude API's discovery error and a **Refresh models** result could carry a provider key; they are now redacted, and so are keys set only in the relay's environment (such as `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`) in what a session's worker sends to the relay.
- **`relay_tool` `list_sessions` with scope `all` no longer skips sessions of a large group.** A page now runs to the end of the group its last session is in, even past `limit`.
- **`update_project`'s `slices.move` takes a slice key in any case** before it checks rights, so it is no longer refused halfway, after earlier steps were applied.
- **`append_note` also escapes a signature look-alike hidden behind invisible characters**, such as zero-width or direction marks.
- **A project's page keeps keyboard focus** on a slice or a button when a move or another session's change repaints it.

### Upgrade notes

- **One database migration, 0056, runs at the first start.** It changes no table: it only gives old live chats a model (see Changed).
- **Copilot chats are not stamped.** Copilot had no default model of its own, so migration 0056 leaves its live chats with no model as they are. From the web UI such a chat takes the model the composer shows on its next send. A schedule, a relay event or an agent's send that names no model takes the model the chat's messages last named; with none, it does not run and asks to choose a model in ⚙. To keep such a chat working from schedules, events and agents, open it and choose its model in ⚙.
- **Name a model in scripts.** Callers of the API and agents that start chats without a model get `MODEL_REQUIRED` with the list to choose from.
- **No new packages.** The root `package.json` and `package-lock.json` are unchanged. The Claude agent SDK stays at 0.3.319; its pinned lock moves ten of its dependencies to newer patch or minor releases. 0.9.42's **Update** button and `oar update` install 0.9.43 as before.
- **Windows autostart:** at its first start 0.9.43 rewrites the launchers OAR wrote earlier (a hand-edited one stays as it is); the restart loop runs from the next sign-in or system start.
- **Developers, after pulling:** the Claude SDK's lock changed; run `npm run test:sdks` again when `npm test` asks for it.

### Downgrade notes

Going back to 0.9.42 is possible: `oar update --to 0.9.42` or `npm install
-g @oar-sh/oar@0.9.42` (in a git checkout: `git checkout v0.9.42`, `npm ci`,
then a relay restart). Migration 0056 changed only data: 0.9.42 starts on
the database as it is, without a warning. What changes:

- **Chats keep the models 0056 gave them.** 0.9.42 reads that model as the
  chat's own, as 0.9.43 does.
- **The provider tabs' Default model fields come back** with the values
  saved before 0.9.43 (0.9.43 left them in the database and ignored any
  change), and 0.9.42 again uses them for a chat or a send that names no
  model.
- **On Windows with autostart on, turn autostart off before you go back.**
  0.9.42 does not recognise the launcher 0.9.43 wrote and leaves it in
  place: it keeps starting 0.9.42 again after every exit but a clean stop,
  without the waits between starts, so a forced `oar stop --now` can see
  the relay come back. Run `oar autostart off` on 0.9.43, go back, then
  turn autostart on again on 0.9.42 (`oar autostart signin` or `boot`).
  `relay-supervisor.log` and the supervisor's state file stay behind and
  do no harm.
- **Going back to 0.9.41 or older,** the 0.9.42 notes apply as well: the
  bots go quiet, and that version drops the bot tokens from
  `relay-secrets.json` the next time it writes that file. Keep your bot
  tokens at hand before you go back.

### Known issues

- On a phone, the ⋮ menu buttons and a milestone's funnel on a project's page are smaller (24 × 38 px) than the page's other 44 px touch targets.
- In a desktop browser, a message sent right after you reopen a chat can, rarely, neither show in the chat nor reach the relay. If your message does not show, send it again. A fix is planned for the next release.

## [0.9.42] — 2026-12-12

Highlights: Telegram bots. Add a bot in Settings, link your chat, and your
sessions send their replies, ask cards and errors there; what you write in
that chat goes to a session, by long poll or, per bot, by webhook. A
project's page filters from a pinned bar and per milestone, reorders slices
and milestones by drag and drop, keeps its scroll position, and opens its
settings in a dialog. 📁 Projects moved into the chat header, next to a ✕
that closes the view. A git checkout no longer installs the agent SDKs with
`npm install`. Two database migrations, 0054 and 0055, run at the first
start.

### Added

- **Slices and milestones reorder by drag and drop on a project's page.** Drag a slice by its head within its milestone, or a milestone by its head among the milestones (a long press, then a move, on a phone); a line shows where it lands, and Esc or a drop outside leaves it. The new order shows at once and is saved on the relay. A closed milestone and its slices stay put, nothing moves while the list is filtered (a press says to clear the filter), and under **Unfinished** the closed milestones keep their places. A list someone else changed meanwhile is not overwritten: the page says so and reloads.
- **Settings → Bots.** Add a Telegram bot with its name and token. The token is checked with Telegram, kept in the relay's secrets file and never shown again. Make a single-use start code with its `t.me` link to link your chat. See whether the bot polls; a stopped poll shows why (a conflict or a refused token) and since when, with **Restart polling**. Set the four notice flags (urgent cards, all ask cards, errors, skip while the app is open; only urgent cards is on by default), replace the token after a revoke in BotFather (the chat stays linked), unlink the chat, or remove the bot. New owner routes: `PATCH /api/bots/:id` and `POST /api/bots/:id/token`. Settings' tab strips now scroll sideways (with the edge fade) at every window width, not only on a phone, so in a narrow window or at a larger text size the last tab is no longer cut off out of reach.
- **Telegram notices from your bots.** A session linked to a bot sends its final reply of each turn, its ask cards and its errors to the bot's chat. Other sessions send by the bot's flags: urgent cards (on by default), all ask cards, errors, and nothing while the app is open in a browser. An agent's `relay_tool` ask card comes with its text and one button per option, and an agent's own question with its text and a note to answer it in OAR; approvals, Safety checks, tool permissions and every other card come with no buttons and none of their text, only a note to open OAR to answer them. Messages are plain text, split at Telegram's 4096 characters. The web push is unchanged, and a Telegram failure never holds it up.
- **Sessions linked to Telegram bots.** A session's right-click menu (a long press on a phone) has **Link to bot**, **Make default for bot** and **Unlink from bot**, and says which session is a bot's default; with several bots one entry, **Telegram bots…**, lists them. The header's ︙ menu has **Telegram bots…** for the open session. A bot's first session is its default, and when the default is unlinked the oldest one left takes over. An archived session cannot be linked or made a default, and keeps the links it has: while it is archived, the bots it is linked to send it nothing and take nothing for it (a plain message to an archived default, a reply to its message or `/use` on it, by number or by a name only it matches (a live session the name matches wins), get a short "archived" answer and nothing is queued; `/sessions` and `/status` mark it), and on unarchive it works again. Other bots keep their usual notices. When the default is unlinked, a live session takes over before an archived one. New owner routes: `POST`/`DELETE /api/bots/:id/sessions/:conversationId` and `POST /api/bots/:id/sessions/:conversationId/default`; GET `/api/bots` lists each bot's sessions, each with whether it is archived.
- **What the linked chat sends.** A message in the bot's linked chat is a prompt to the bot's default session; a reply to one of the bot's messages is a prompt to that message's session (or, on an ask card's message, a typed answer to it). A prompt goes in as an agent's send does and steers a running turn; a failure is told in the chat. A button press answers a `relay_tool` ask card when it is still open; every other card is left open and the press says to answer it in OAR. Commands: `/sessions` lists the linked sessions, `/use` with a number or a name picks the default, `/status` says what the default is doing, `/help` lists them. Every other chat is ignored. Only text messages are taken.
- **Webhook mode per bot.** **Switch to webhook** in Settings → Bots has Telegram post the bot's updates to the relay's public https address instead of being polled; **Switch to polling** removes the webhook with Telegram and polls again. A bot never polls and takes webhooks at once. The new public route `POST /api/telegram/:botId/webhook` takes an update only for a bot in webhook mode whose secret header matches (checked in constant time against a hash; the secret itself is kept nowhere); everything else, a bot in polling mode included, gets the same empty 401, so in polling mode the route accepts nothing. An update Telegram delivers twice is handled once. A new token in webhook mode removes the webhook and polls again. New owner route: `POST /api/bots/:id/mode`. Webhook mode needs the relay's public https address (Settings → Remote relays, or OAR opened over https).

### Changed

- **A project's page filters from its pinned bar.** **Hide finished** left the page's head: a funnel in the pinned bar beside **← Projects** opens a small popover with a search field and the choice of **All**, **Unfinished** (open and parked) or **Finished** (closed) milestones, each with its count, so the list can be filtered at any scroll position. The search filters as you type, over milestone titles and keys and slice keys, titles and owner sessions, and opens the milestones it finds. The funnel lights up with the number of milestones left out while the list is filtered. This browser keeps the choice per project (a Hide finished that was on reads as Unfinished); the search is not kept. **Refresh** is a 🔄 button.
- **A project's settings open in a dialog.** The **Settings** fold left the page: **⚙** in the pinned bar, between the funnel and **🔄**, opens **Project settings** in a dialog with the same form, which **✕**, Esc or a press outside it closes; a refresh behind it keeps what you typed. While the project moves, the move shows under the page's head with **Resolve now** and **Cancel move**, and the **⚙** has a dot.
- **A milestone on a project's page filters its own slices.** A funnel beside the milestone's **⋮** (shown when it has slices) opens a popover with a search over slice keys, titles and owner sessions, and the six states with their counts, **All** and **None**. The funnel lights up with the number of slices left out; the milestone's progress still counts every slice, and with none left it says "No slice matches". The page's own funnel applies as well. This browser keeps the states per project and milestone; the search is not kept. The milestone's and the slice's menu buttons are both **⋮** at one size, and a tap beside a head's buttons no longer folds or unfolds it.
- **A slice being verified spins on a project's page.** An implemented slice shows the spinner before its state, labelled *Being verified*, while a session other than its implementer or claimer works in it, and its milestone's head spins as well. It stays under **Implemented** in the milestone's funnel.
- **The chat's billing is a word in the composer's label.** The **Subscription** / **API key** pill is gone: a Claude chat's label ends with **Code** (orange, the Claude subscription) or **API** (yellow, an API key), and a tap on the word opens the settings at **Billing**. The background-task row above the composer is gone as well: its summary is a chip in the label row, such as **2 finished**, that opens the task panel above the composer.
- **Projects opens where it was left.** A project's page and the project list keep their scroll position in this browser, per relay and project, and come back to it once the page has painted. The Inbox's **Reopen** of a slice opens its page at that slice instead, also when no Reopen dialog opens because the slice changed meanwhile.
- **📁 Projects is in the chat header, with a ✕ for the views.** 📁 Projects moved from the sidebar's head into the chat header after 📊, with a twin in the ︙ menu when there is no room. While Projects, the Inbox, Status or Media stands in the transcript's place, a ✕ in the header closes it as Back does; in Projects the header holds only 📁, ✕ and ︙.
- **The chat header's chips join the title row when they fit.** The chips under a chat's title (its folder and the others) are one row that sits beside the title when there is room, else on a second row; only the folder shrinks. The header never takes more than two rows.
- **A git checkout no longer installs the agent SDKs with `npm install`.** The Claude Agent SDK, the Cursor SDK and koffi left the root `package.json`, together with the Anthropic SDK, the MCP SDK and zod; the pins in `server/agent-sdks/` are their only versions, and `scripts/agent-sdk-lock.mjs` now writes those locks under the repository's npm settings, the 21-day age rule included. A relay started from a checkout downloads the SDKs of the providers in use into the same folder as a global install (`~/.oar/sdks`, `%APPDATA%\oar\sdks` on Windows), and the checkout's unit tests load them from `.oar-test-sdks` at its root. Nothing changes for installed users: the package ships the same files.

### Fixed

- **A bot that has just started polling no longer shows "Not polling."** The answer to **Add bot**, **Restart polling** and **Replace token** showed the bot as not polling until its first round with Telegram ended, though it was polling. It now shows "Running: listening to Telegram." at once; a first round that fails still moves it on to its stopped or retrying line.
- **The chat repaints after you leave a project's page with text selected on it.** Text selected on a project's page, the project list, the Inbox, Status or Media held the transcript's render back after the view was left, until the selection went away. A selection now holds a repaint only when it lies in the transcript itself, and one made before a view came or went lets go.

### Upgrade notes

- **Two database migrations run at the first start**: 0054 adds the tables of the bots and their session links, 0055 the table of the messages the bots sent. Both only add tables. A bot's token is not in the database but in the relay's `relay-secrets.json`, under the bot.
- **No new packages.** The runtime dependencies are unchanged; six development packages, the agent SDKs among them, left the root `package.json` (see Changed). 0.9.41's **Update** button and `oar update` install 0.9.42 as before.
- **Developers, after pulling:** run `npm ci` (it removes the SDK copies from `node_modules`), then `npm run test:sdks` once per checkout; `npm test` names that command when the folder is missing or the pins changed. A relay running from a checkout: run `node bin/oar.js sdk install claude` and `cursor` (on Windows also `koffi`) before its restart, so no chat waits for a download.

### Downgrade notes

Going back to 0.9.41 is possible: `oar update --to 0.9.41` or `npm install
-g @oar-sh/oar@0.9.41` (in a git checkout: `git checkout v0.9.41`, `npm ci`,
then a relay restart). The database stays at migration 0055: nothing is
undone, and 0.9.41 starts on it and ignores the bot tables. What changes:

- **The bots go quiet.** 0.9.41 has no bots: no poll, no notices to
  Telegram, nothing from the linked chat reaches a session, and Settings
  has no Bots tab. Their rows stay in the database and work again on
  upgrading.
- **0.9.41 can drop the bot tokens from `relay-secrets.json`.** It reads
  that file without the bots, and the next time it writes the file (an
  owner-token rotation in Settings or with `oar setup --new-token`, a token
  put back into `config.json`) the bots' tokens and webhook secrets are
  gone. A start that only reads the file keeps them. Back on 0.9.42 such a
  bot shows "Not polling: the bot has no token." and needs its token again
  with **Replace token**; its name, notice flags, linked chat and session
  links are still there. Keep your bot tokens at hand before you go back.
- **A bot in webhook mode stays registered with Telegram** while 0.9.41
  runs, which answers Telegram's deliveries with an error, as it has no
  such route. 0.9.42 never asks Telegram to drop waiting updates: back on
  0.9.42 the bot takes the updates Telegram still holds when Telegram sends
  them again. How long Telegram keeps them is Telegram's rule.

### Known issue

- On a phone, the ⋮ menu buttons and a milestone's funnel on a project's page are smaller (24 × 38 px) than the page's other 44 px touch targets.

## [0.9.41] — 2026-12-10

Highlights: Grok takes an xAI API key saved in Settings, and `XAI_API_KEY`
now reaches Grok workers only. Tab events from your linked Chrome reach an
agent only while "Agents may use linked browsers" is on. An answer to a
plan stub's card is no longer lost while its project is archived or moving,
and a second click on a "…" on a project's page closes its menu.

### Added

- **An xAI API key for Grok.** **⚙️ Settings → Providers → Grok** has an **xAI API key** field with Save and Remove. Grok chats use, in this order, the saved key, `XAI_API_KEY` in the relay's environment, or the host's `grok login`, and the tab shows which one is in use. A key must be 8 to 512 printable ASCII characters with no spaces. The key stays on the relay: the browser learns only whether one is saved, and what a Grok chat's agent prints loses it, as with the DeepSeek and Claude API keys; a failed Grok model discovery does not quote it either. Saving another key or removing it restarts the running Grok chats with their next message. Where the relay runs in a container, the saved key can stand in for `XAI_API_KEY` in the container's environment.

### Changed

- **`XAI_API_KEY` reaches Grok workers only.** A key in the relay's environment used to go to every worker; it is now handed to Grok workers alone, and under tmux through the same owner-only file as the other provider keys, so a Grok worker gets it even when the tmux server was started without it. With no xAI key in the relay or in Settings, a Grok worker still sees one the tmux server or your profile has, and uses it before the `grok login`; the Grok tab cannot see that key and names the login.
- **An answer to a plan stub's card waits while its project is archived or moving.** Before, the card closed and the answer never reached the slice. Now the answer is refused and the card stays open: `POST /api/relay-question/:id/answer` (and `POST /api/relay-asks/remote/answer`, a paired relay's Inbox) answer 409 with the project's code, `PROJECT_ARCHIVED` (unarchive the project to answer, or dismiss the card) or `PROJECT_MOVING` (try again shortly); the reason shows in a toast and the card stays open. A dismissal always goes through; on such a project the slice then keeps no note of it.
- **A project's stub floor takes a whole number only.** `stubFloor` in `PATCH /api/projects/:id` must be a JSON number from 0; `true`, `"12"` or `""` are refused, as `-1` and `1.5` were. `null` sets it back to 0.
- **Tab events follow "Agents may use linked browsers".** `browser_tab_shared` and `browser_tab_unshared` carry a shared tab's address and title, so they now reach an agent's subscription only while the owner's setting **Agents may use linked browsers** is on, like a `browser` call. While it is off, a `subscribe` that names either is refused with 403 `REMOTE_RELAY_BROWSER_DISABLED` before any card, and nothing is stored. Switching the setting off stops new tab events and drops the ones the relay still holds (in the 30 s batching, a digest, quiet hours, or waiting for a paired relay's fetch), so switching it on again brings none of them back; the subscription stays. One already written into an event message waiting in the agent's queue can still arrive. A paired relay still needs that relay's browser access as well, and that relay's setting on; an event the watching relay has already fetched may still be delivered there. There is no new card.

### Fixed

- **A second click on a "…" on a project's page closes its menu.** It opened the menu again.
- **`update_project` asks the milestones right before any change when a slice moves into a parked milestone named by a key the same call gives it** (a rename, or a milestone it adds and parks). Before, the right was missed up front: the call stopped at the move, with the earlier changes made and no card shown.
- **A line of an `append_note` paragraph that plainly opens like a signature is escaped**: one that starts, after optional whitespace, with an underscore or asterisk followed by a digit.

### Upgrade notes

- **No database update runs**: 0.9.41 adds no migration. A saved xAI API
  key is one more row of the relay's existing settings table. There are no
  new packages and the runtime dependencies are unchanged, so nothing is
  reinstalled.
- **The update into 0.9.41 is run by 0.9.40's updater**, the **Update**
  button and `oar update` alike: `npm install -g --ignore-scripts
  @oar-sh/oar@0.9.41` with the npm the relay finds, then a relay restart, as
  before.
- **Workers other than Grok's no longer get `XAI_API_KEY`** from the relay's
  environment. A Grok chat signs in as before: with `XAI_API_KEY` if it is
  set, else with the host's `grok login`.
- **A subscription that names `browser_tab_shared` or
  `browser_tab_unshared`** stays as it is, but brings tab events only while
  **Agents may use linked browsers** is on.
- **A paired relay that still runs 0.9.40** keeps its own rules: it sends
  its tab events to the relays it gave browser access whatever its setting,
  and an answer to one of its plan stubs' cards closes the card even while
  the stub's project is archived or moving.

### Downgrade notes

Going back to 0.9.40 is safe: `oar update --to 0.9.40` or `npm install -g
@oar-sh/oar@0.9.40` (in a git checkout: `git checkout v0.9.40`, `npm ci`,
then a relay restart). There is no migration to undo; 0.9.40 starts on the
database as 0.9.41 left it. What changes back:

- **A saved xAI API key is not used.** It stays in the database, but 0.9.40
  neither reads nor shows it, and has no field to remove it: Grok signs in
  with `XAI_API_KEY` in the relay's environment or the host's `grok login`.
  On upgrading again the saved key is in use again.
- **`XAI_API_KEY` in the relay's environment reaches every worker again**,
  as before 0.9.41.
- **Tab events reach subscriptions whatever the setting** **Agents may use
  linked browsers** says, and a subscription to them is no longer refused
  while it is off.
- **An answer to a plan stub's card on an archived or moving project closes
  the card and is not written into the slice**, as before 0.9.41. A
  project's stub floor takes `true`, `"12"` or `""` again.

### Known issue

- On a phone, the "…" menu buttons on a project's page are smaller (24 × 38 px) than the page's other 44 px touch targets.

## [0.9.40] — 2026-12-10

Highlights: you change a project yourself on its page. Each milestone and
each slice has a "…" menu to rename, add, close, park, edit, drop and
restore, and a link can be removed. Agents mark a slice merged, file a
question as a plan stub, read a big project briefly, add to a slice's notes
and rename milestones. On a desktop, pictures above the message you read
no longer move it.

### Added

- **Change a project on its page.** Each milestone's head has a **…** menu: **Rename…** (title, goal and key; a closed milestone keeps its key), **Close** (off, with the reason under it, while slices are open, a verification waits or the milestone is parked), **Reopen** for a closed one, **Park** or **Unpark**, and **Add slice…** (key, title, notes, planned or ready) while it is not closed. **Add milestone** ends the list. Each slice has a **…** menu beside its head: **Edit…** (title, notes and spec, and planned or ready while it is one of the two), **Reopen…** for a verified slice, **Move to milestone…**, **Drop…** (asks why) and **Restore to planned** for a dropped one. Each link of a slice has a **Remove** that asks first. Every other change goes with the version the page showed (a link has none): when the project changed meanwhile, the dialog closes, says so and the page reloads. On a phone every menu and dialog fits the screen, and Esc or Cancel gives the **…** the focus back.
- **Agents mark a slice merged.** Whether a slice's commit has reached the project's target branch is now a mark beside its state, apart from verified. When a verified slice's commit check answers ok, the relay sets it by itself; a session sets it with `update_slice {merged: {commit}}` on an implemented or verified slice (the right to plan, and a project with a repository), checked as for a verify: ok is stored, pending is stored as pending, a commit that is missing or not on the target branch is refused. The page shows **merged** (or **merged?** while the check is pending), and the mark stays when the slice is reopened.
- **An agent's question as a plan stub.** `ask` with `stub: true` and a project of this relay (the slices right) shows the question as a card as usual and files it as a planned slice of the project's first parked milestone, keyed `ps-NNNN`, with the question as title and the detail as notes. The number is the relay's next one, past every `ps-` key with a number (`ps-0001`) it holds and past the project's stub floor (`stubFloor`, 0 by default, the owner's alone, set with `PATCH /api/projects/:id`; the page has no field for it). Your answer or dismissal of the card is written into the slice. A project without a parked milestone refuses it.
- **A big project read briefly.** `read_project` with `view: "compact"` answers per milestone its key, title, state and slice counts, and per slice its key, title, state, claimer (while it is in progress or implemented) and warning kinds, and where they apply its merged mark, its plan stub (number, and whether it is answered) and that a verification waits on you; `states` narrows the slices. A full answer longer than 100,000 characters says so at its top and names the compact view.
- **Agents add to a slice's notes.** `update_slice` with `append_note` adds a dated paragraph signed with the writing session at the end of the notes. It needs no right, two agents' appends both land, and one that would pass the notes' limit of 20,000 characters is refused with the room left.
- **Agents rename milestones.** `update_project` with `milestones: {update: [...]}` changes a milestone's key, title or goal (the right to plan); a closed milestone keeps its key.
- **Another session corrects a slice's implemented commit.** A session outside the line of the one that set a slice implemented (its implementer archived, say) sends `implemented` again with the right to plan and a `note`: the record keeps the implementer and names who corrected it, and the history keeps the commit and branch before and after. Every session that corrected it may not verify the slice, also after you reopen it; you may. A verified slice is not changed this way.
- **A session on a paired relay linked from the project's side.** `create_session` or `update_session` with `project_relay: "this"` links a session on a paired relay to a project this relay keeps; the paired relay takes that link only from the project's own relay. On `update_session`, a paired relay's "no such project" names `project_relay: "this"` when a project by that name is kept here.

### Changed

- **A slice's Reopen and Move are in its "…" menu.** They were buttons in the slice's folded body; the Inbox's **Reopen** opens the same dialog.
- **A pending commit check from a folder that is not a checkout says so in plain words.** Beside the reason (`no_checkout`, `not_a_repo`, named before as well) the answer says that the calling session's folder is no git work tree, or that it has none, and to give it a checkout as its cwd (`update_session` `cwd`), fetch there and send the verify or the merged mark again.

### Fixed

- **On a desktop, pictures above the message you are reading no longer move it** after a page load or after the conversation list is folded or unfolded. The size cap of attached pictures now follows the transcript's width whenever it changes; before, it waited for the next focus change and then shrank the pictures above the message.

### Upgrade notes

- **Two database updates run at the first start** (migrations 0052 and
  0053). They only add things: two columns of the project slices (the
  merged mark and the plan stub), one column of the projects (the stub
  floor, 0 for every project) and a table with the relay's last stub number.
  Nothing that is there already is changed. There are no new packages and
  the runtime dependencies are unchanged, so nothing is reinstalled.
- **The update into 0.9.40 is run by 0.9.39's updater**, the **Update**
  button and `oar update` alike: `npm install -g --ignore-scripts
  @oar-sh/oar@0.9.40` with the npm the relay finds, then a relay restart, as
  before.
- **A paired relay that still runs 0.9.39** and keeps a project takes no
  milestone rename, no `append_note` and no merged mark: the call answers
  that the home relay is older and that it was not applied, with the other
  changes of the same call made there. A compact `read_project` of its
  project comes back compact all the same: that relay answers in full and
  this relay makes the compact answer. A session on it is not linked to a
  project of this relay with `project_relay: "this"`: it finds no such
  project and refuses; link it from that relay's side.

### Downgrade notes

Going back to 0.9.39 is safe: `oar update --to 0.9.39`, or `npm install -g
@oar-sh/oar@0.9.39` and then a relay restart (in a git checkout:
`git checkout v0.9.39`, `npm ci`, then a relay restart). 0.9.39 starts on the updated database as it is: it
ignores the new columns and the new table and leaves them alone. What
changes back:

- **Merged marks are not shown and not set.** 0.9.39 shows no **merged**
  mark and sets none when a commit check answers ok. The marks stay in the
  database and show again on 0.9.40.
- **A plan stub is an ordinary planned slice.** It keeps its `ps-NNNN` key,
  title, notes and milestone, without its card's question and answer. An
  answer you give its card under 0.9.39 is not written into the slice, also
  not after going forward again; the card keeps it. Back on 0.9.40 the
  stubs show again with what was written into them, and the next stub is
  numbered past every `ps-` key with a number, so no number is given twice.
- **The project page has no "…" menus**, no **Add milestone** and no link
  **Remove**; a slice's **Reopen** and **Move** are in its folded body again.
- **A project moved to or from a relay on 0.9.39** arrives without its
  merged marks, its stubs' cards and its stub floor; its slices stay with
  their keys, titles and notes.

### Known issue

- On a phone, the "…" menu buttons on a project's page are smaller (38 × 24 px, width × height) than the page's other 44 px touch targets.

## [0.9.39] — 2026-12-10

Highlights: agents work in the tabs you share from your own Chrome. The
new Browser link lets them inspect, and in debug mode drive, a linked
browser through `relay_tool`, on a paired relay too, and tells them when
you share a tab or stop sharing it. A project's page can hide its finished
milestones, and the download is smaller.

### Added

- **Browser link: agents look at the tabs you share in your own Chrome.** The OAR browser extension (a separate program) links a Chrome profile to the relay on the same machine with a pairing code from **⚙️ Settings → Browser link**, over loopback only. You share single tabs in it, in look or debug mode, and `relay_tool`'s new action `browser` inspects them: the DOM, styles, layout, a screenshot, the console and network, and in debug mode also running code, navigating and reloading. It needs the owner's setting **Agents may use linked browsers** (off by default) and your Allow on a card (once, or for the session); `relay_tool` is offered for it even with no paired relay. A screenshot becomes a file on the agent's relay that a markdown image shows, kept 14 days and 1 GB at most. A paired relay's agents can use your linked browsers when you tick **may use my linked browsers** on its row in Settings → Relays. An agent that subscribes to the relay events `browser_tab_shared` and `browser_tab_unshared` is told when you share a tab and when it stops being shared (paused, closed, expired or disconnected), on a paired relay only while it may use your linked browsers. The npm package's unpacked size ceiling went to 14.5 MiB. See [Browser link](docs/browser-link.md).
- **Hide finished milestones on a project's page.** A **Hide finished** button in the page's head leaves out the closed milestones and says how many it hides; open milestones stay, even when all their slices are verified. It is off until you turn it on, and this browser keeps the choice per project. A slice the Inbox opens in a hidden milestone shows that milestone anyway.

### Changed

- **A smaller download.** The npm package no longer carries KaTeX's .woff and .ttf fonts (about 800 KB, 40 files); math is drawn with its .woff2 fonts, which every browser the web app runs in uses already.

### Fixed

- **A draft's Discard closes only its own page.** A Discard of an import's draft that answered after you had switched to another project's page closed that page.
- **A project's page keeps "since your last visit" when you reopen it quickly.** Closing and reopening a project's page while it was still reloading lost the line.
- **A project's page opened by a link counts new changes again.** A last visit kept under the project's key, which could be another project's from before a rename, could be higher than the project's newest change and hide the next ones; it now counts at most up to that change.
- **A project's list of changes names every change in words.** A repository proposed, dismissed or ended without a change, an import handed to the owner, and a slice state set by an import showed their raw action names (such as `repo.propose`).
- **A project's page opened by a link updates by itself again.** A page opened by the project's key did not reload when the project changed, so it showed old slices and states until you reopened it.
- **A Claude API or DeepSeek chat's commands have the session's agent token again.** Their CLI's environment left out every `OAR_*` variable, `OAR_AGENT_TOKEN` among them, so after switching a chat from Claude to Claude API a shell command that called the relay's API with `$OAR_AGENT_TOKEN` had no token until the chat was switched back. The token is now put back for them, as a Claude chat's CLI inherits it.
- **A file preview that fails says why.** A workspace or drive file the relay refused to preview (for example a 403 from a proxy or a path outside the allowed drives) showed only "Failed to load file preview". It now shows the relay's reason and the HTTP status, for example "Failed to load drive file preview: Path is outside the allowed drives (HTTP 403)", or that the relay could not be reached.
- **A verify's line of creators gets the right answer when it stops.** A line that stopped through an earlier session's own line, at a session the relay does not hold or at a loop, could get the "too long" note instead of the refusal, and the other way round. The note now comes only when the line really runs past its limit.

### Known issue

- On a desktop, pictures that load above the message you are reading can still move it after a page load or after the conversation list is folded or unfolded.

## [0.9.38] — 2026-12-08

Highlights: agents propose a project's repository and you confirm it with
one click. A commit check that stays pending, a slice verified before the
slices it depends on, and a slice you reopen now get your attention or tell
the agents that worked on it. Markdown previews show the right `<picture>`
source for your theme and play `<video>` and `<audio>` sources, long
messages with many maths markers render faster, and code highlighting is
updated to fix a page hang.

### Added

- **A commit check still pending gets your attention.** A verified slice whose commit check is still pending 2 hours after the verify now has the warning `commit_pending` (told once; before that it shows quietly), and the Inbox shows one **Commit check · waits on you** card per project listing those slices, each with **Check again** and **Reopen** (Reopen opens the project's page at the slice's dialog). Check again is off, with the reason, once the slice's week of re-checks has ended or the check cannot answer. The card goes by itself once each check answers ok; a paired relay's Inbox shows it to open there. An agent can now check a pending commit at once by sending `verified` again on the slice: only an ok is stored, and every `verified` with a repo answers the check it ran as `commitCheck`.
- **A reopened slice tells the agents that worked on it.** When you reopen a verified slice, the session that implemented it and the one that verified it (or asked you to) get a message with the slice, its new state and your reason, on a paired relay too; archived sessions are skipped. The page says how many were told, and the slice shows **Reopened by the owner** (the warning `reopened`, shown and not told) until it is verified again or dropped.
- **Agents propose a project's repository; you confirm it with one click.** An agent's `update_project` with `repo` and `branch` used to come back with them under `ignored`; it now files a repository proposal. It is stored but not in use: commit checks use only the line you confirmed. The project's page shows **Proposed by …** with **Confirm**, **Edit** and **Dismiss**, and the Inbox has a **Repository · waits on you** card; only you decide it, and a line proposed again after a confirm waits for a new confirm. A proposed URL loses its user name, password, query and fragment, a `user@host:path` line keeps its user (the SSH login) and loses only a password, and `owner/repo` is refused: a full URL or `user@host:path` is needed. An agent that creates a project without a repository gets the warning "no repository proposed", with its checkout's origin and branch as a suggestion. A relay on an older OAR that keeps the project answers "the home relay is older: the repository proposal was not applied".

- **A slice verified before its dependencies gets a warning.** A verified slice that depends on a slice that is not verified (or was dropped) now has the warning `verified_before_dependency` on the project's page and in `read_project`, told once to a `project_changed` subscription; it goes once the dependency is verified or the dependency is removed, and comes back when the dependency is reopened. The `update_slice` that verifies such a slice is still taken, and its answer carries a `note` naming the open dependencies.

### Fixed

- **A proposed repository is the one you see, the hint stays quick, and an import keeps its call.** A repository URL or branch with an invisible or bidi control character (a zero-width space, a direction mark, a soft hyphen, a control character) is refused, and so is a branch with any space, because the Inbox card cannot show them as they are. This holds for every repository line, an agent's proposal and the one you set yourself alike, so a branch name with an invisible joiner, as some emoji have, is refused too. The suggestion a new project gets from its checkout now gives up after 3 seconds even while other git reads are busy. An import session's `repo` and `branch` come back under `ignored` again instead of refusing its whole `update_project`.
- **A picture in a markdown file's HTML preview shows the variant that matches OAR's theme.** A `<picture>` with a dark and a light `<source>` (the usual README logo) now shows the one for OAR's light or dark theme instead of its fallback image, and an image with `srcset` shows one of its candidates. A `<video>` or `<audio>` plays the first `<source>` it can play.
- **Long messages with many `$` signs, or with unclosed `\begin{…}` environments, render faster.** The search for the next formula no longer reads the rest of the message at every `$`, and a paragraph of unclosed environments is searched once instead of once per line. What is shown as a formula is unchanged.
- **Long messages with many `\begin{…}` environments that an `\end{…}` nearby never closes render faster.** Each paragraph's environments are now paired with their ends in one pass, instead of searched from every `\begin` to the size limit. What is shown as a formula is unchanged.
- **Long messages with many unclosed maths blocks render faster.** A `\begin{…}`, `$$` or `\[` that starts a block and that no closer ends (for example, one before every heading) is searched once now, instead of each time to the size limit. What is shown as a formula is unchanged.
- **A relative image in a markdown file ignores a query written after it.** `x.png?v=2` loads `x.png` from the file's folder. Before, the query was added to the relay's own address of the file: on a drive it was refused, in the workspace it could load the file from the wrong folder. An anchor (`chart.svg#part`) is kept.
- **A relative image of `.`, `..` or a folder (`img/`) in a markdown file loads nothing**, instead of asking the relay for a folder and being refused.
- **A `<picture>` in a markdown file shows an image, and a `<video>` or `<audio>` with `<source>` children plays one of them.** Both showed nothing before; which one is picked is in the entry about the theme above.
- **An image wrapped in another element inside a `<picture>` shows the image a browser would.** It now shows its own address instead of the picture's `<source>`, and an image in a `<picture>` inside another `<picture>` shows the inner picture's source. An image address that starts with a non-breaking space or a byte order mark now loads without it.
- **A slice's commit must be its full id.** `update_slice` refuses a short hash, as before, now naming `git rev-parse <hex>` to get the full id, and also refuses a full-length id ending in 12 or more zeros (a short hash padded to length), at implemented and verified, on a paired relay and in an import too. The tool's description no longer says a short hash is taken.
- **A headless Chromium browser is named Chrome** (since 0.9.36, whose notes left it out). A browser that a script or a test run drives without a window calls itself HeadlessChrome; it now signs in as "Chrome on Linux" (or its system) in **Settings → Security → Browsers signed in** and in the *New browser signed in* notice, where it was "Safari on …" before. A browser that signed in earlier keeps the name it got then until you **Rename** it.
- **A project's page opened from a link remembers the same as one opened from the list.** A link may name the project by its key, and the milestones opened or closed, the slices unfolded and the last visit were then kept apart from the page opened from the list. They are kept once per project now; what a page opened by a link kept before joins them when you next open it, and where the two disagree on a milestone, the list's page wins.
- **A paired relay's wrong answer about where a session came from no longer blocks that session's project checks for good.** When a session was created on another relay before such lines were recorded, OAR asks that relay for the session's line of creators. It now keeps the answer only when its own check of the whole line agrees, first filling in any other such older session the line runs through, so the next answer can still make the session verify.
- **The 0.9.36 notes on folding a slice, completed.** A folded slice's head also keeps its activity spinner, while a session works on it, and its **⚠** badge with the count of its warnings; the 0.9.36 entry "Fold a slice on a project's page" left both out. The app is unchanged.
- **A crafted C or C++ code block can no longer make the page hang while it is highlighted.** Code highlighting uses highlight.js 11.12.0 (was 11.9.0), which fixes it: a long run of words took seconds and more to highlight. A `<script>` block inside an HTML code sample is now always highlighted as JavaScript.
- **The project page no longer gets stuck on loading when you switch projects, or close and reopen one, while older history is still loading.** A switch (or close) while the page was paging back to your last visit left the next page on "Loading the project…" until a manual Refresh, and so did opening the same project again; the stale answer is now left behind and the new page loads.

### Upgrade notes

- **No database update and no new packages.** 0.9.38 starts on 0.9.37's
  database as it is, and its runtime dependencies are the same versions as
  0.9.37's. The new warnings are worked out when a project is read, not
  stored; a repository proposal is kept in the project's changes.
- **The update into 0.9.38 is run by 0.9.37's updater**, the **Update**
  button and `oar update` alike: `npm install -g --ignore-scripts
  @oar-sh/oar@0.9.38` with the npm the relay finds, then a relay restart, as
  before.
- **A repository line saved under 0.9.37 stays as it is**, also one with an
  invisible or bidi control character or with a non-ASCII space in its
  branch, and commit checks keep using it. Saving such a line again, or
  proposing one, is refused.
- **A paired relay that still runs 0.9.37** and keeps a project does not
  take a repository proposal: an agent's `update_project` with `repo` and
  `branch` is answered with "the home relay is older: the repository
  proposal was not applied", and the other changes of the same call are made
  there (the answer lists them).
- **A session on a paired relay that still runs 0.9.37** is not told when
  you reopen a slice it worked on: that relay does not take the message.
  The page still counts it as "on a paired relay being told"; that it was
  skipped because that relay is older shows only in this relay's log.
- **A relay on 0.9.37 that watches a project here** with `project_changed`
  reads the new warnings by their names, for example `warning
  verified_before_dependency on slice "<key>" (<id>)`.

### Downgrade notes

Going back to 0.9.37 is safe: `oar update --to 0.9.37` or `npm install -g
@oar-sh/oar@0.9.37` (in a git checkout: `git checkout v0.9.37`, `npm ci`,
then a relay restart). There is no database change to undo. What changes
back:

- **A repository proposal waits unseen.** 0.9.37 shows no **Proposed by …**
  on the project's page and no **Repository · waits on you** card, and it
  cannot be confirmed or dismissed there. Commit checks keep using the
  repository you confirmed. Back on 0.9.38 the waiting proposal shows again
  as it was. Under 0.9.37 an agent's `repo` and `branch` come back under
  `ignored` again, and a call with nothing else is refused as having
  nothing to do.
- **The new warnings go.** A verified slice whose commit check is still
  pending shows `commit_check` ("The commit check is still pending.") again,
  told once after its first hourly re-check, and there is no **Commit check
  · waits on you** card; `reopened` and `verified_before_dependency` are not
  shown. An agent's `verified` on a verified slice is answered as unchanged
  and runs no check.
- **A repository line with an invisible or bidi control character**, or a
  branch with a non-ASCII space, can be saved again under 0.9.37.
- **A project's page opened by a link with the project's key** keeps its
  opened milestones, unfolded slices and last visit apart from the page
  opened from the list again; what 0.9.38 already joined stays with the page
  from the list.
- **Lines of creators 0.9.38 filled in stay**, and 0.9.37 uses them.

## [0.9.37] — 2026-12-06

Highlights: a slice can move to another milestone of its project, from its
page or by an agent, and keeps everything it has. Projects opens again where
you left it, and images and links in a markdown file load from that file's
folder.

### Added

- **Move a slice to another milestone.** A slice on a project's page has **Move to milestone…**: pick an open or parked milestone of the same project and where the slice goes in it; the page then opens that milestone and shows the slice there. Agents move slices with `update_project` (`slices.move`), with the right to plan, and from an open milestone into a parked one with the right to close, park and unpark milestones as well. The slice keeps its id, state, history, links, checks, usage and dependencies, and the project's changes show the move. A closed milestone on either side refuses it. A `project_changed` subscription is told of a move to another milestone; a subscriber whose relay runs an older OAR reads it as `warning on slice "<key>" (<id>)`. A relay on an older OAR that keeps the project refuses an agent's move with "the home relay is older: slices.move was not applied", and a write with a move never waits in the queue while that relay does not answer.

### Changed

- **Projects remembers where you were.** **Projects** opens again at the project you had open, also after a reload or a relay restart, and a milestone you closed stays closed and one you opened stays open (this browser remembers it, per project). Leave a project with **← Projects** or Back and Projects opens at the list next time; a link to a project still wins, and a remembered project that is gone, archived or moved opens the list. If the relay does not answer, the list shows this time and the project is tried again next time.

### Fixed

- **Images and links in a markdown file now load relative to that file's folder.**
- **A session another relay created before lines were recorded can verify slices again:** the relay asks the creating relay for the missing line of creators, and when that relay cannot answer the refusal says why.

### Upgrade notes

- **No database update and no new packages.** 0.9.37 starts on 0.9.36's
  database as it is, and its runtime dependencies are the same versions as
  0.9.36's.
- **The update into 0.9.37 is run by 0.9.36's updater**, the **Update**
  button and `oar update` alike: `npm install -g --ignore-scripts
  @oar-sh/oar@0.9.37` with the npm the relay finds, then a relay restart, as
  before.
- **A paired relay that still runs 0.9.36** and keeps a project leaves a
  move out: an agent's `slices.move` there is answered with "the home relay
  is older: slices.move was not applied", and the other changes of the same
  call are made there (the answer lists them). A call that only moves
  changes nothing there. Moves on this relay's own projects are not
  affected.
- **A relay on 0.9.36 that watches a project here** with `project_changed`
  reads a move to another milestone as `warning on slice "<key>" (<id>)`.

### Downgrade notes

Going back to 0.9.36 is safe: `oar update --to 0.9.36` or `npm install -g
@oar-sh/oar@0.9.36` (in a git checkout: `git checkout v0.9.36`, `npm ci`,
then a relay restart). There is no database change to undo. What changes
back:

- **A moved slice stays where it was moved.** 0.9.36 shows it in the
  milestone it went to, at its place there, with its id, state, history,
  links, checks and dependencies; both milestones keep their order.
- **The project's changes name only where a slice went:** a move shows as
  "Slice <key> moved to <milestone>", without the milestone it came from.
- **Slices cannot be moved under 0.9.36.** Its page has no **Move to
  milestone…**, and an agent's `update_project` leaves `slices.move` out:
  a call that only moves is refused with "update_project needs something to
  do: create, name, goal, milestones, slices, close_milestone or propose",
  and a call that does more makes its other changes and lists
  `slices.move` as ignored.
- **A move on a paired relay's project** that runs 0.9.37 reaches a
  `project_changed` subscription here as `warning on slice "<key>" (<id>)`.

## [0.9.36] — 2026-12-05

Highlights: projects get easier to start and to steer. **Import a project**
reads an existing folder and its git history into a draft you confirm. A
project moving here waits for your **Accept**. A project's page shows its
warnings, its usage, and which slices and milestones are being worked on,
with each slice folded to one line until you open it. Standing rules reach
every session on a project, agents can propose more, and a milestone can be
parked for later.

### Added

- **Import a project.** **Import a project** in the Projects view starts a session that reads an existing project's folder and git history, read only, and writes what it finds as a draft: milestones, slices and their states. A slice it calls verified stays verified only when this relay's commit check answers ok. The session runs in agent mode, held to reads inside the folder and to its own draft; no agent can change its mode. It asks only through its question card, and hands the draft over when it is written. The Inbox and the project page say whether the import works, asks a question, or stopped before it handed the draft over. The Inbox shows the draft with **Discard** (the draft is deleted) and, once it is handed over, **Confirm** (the project becomes active). The Inbox card changes as soon as a turn of the import ends, without a reload. Told to go on after it handed the draft over, the import works again, and **Confirm** waits until it hands the draft over again; a question you ask it, or your own edits to the draft, do not take the hand-over back. On Copilot and OpenAI the session has no shell, so it reads the folder's files only and posts no plan card. A Claude import's billing cannot be switched to the API key until the draft is confirmed or discarded.
- **A project moving here waits for your Accept.** When a paired relay moves one of its projects to this relay, your Inbox shows a **Move · waits on you** card with **Accept** and **Refuse**; nothing lands before you accept. **Refuse** can carry a reason, which the other relay shows in the project's history. Meanwhile the project stays read-only on its old relay, whose page says it waits for you. When the old relay does not take requests from paired relays right now, **Accept** says so and the card stays. A relay with too many moves waiting for an answer refuses a new one, and the relay it comes from says why. A paired relay that runs an older OAR takes a project at once, as before, and the list of relays to move to says so.
- **Cancel a move.** **Cancel move** on a moving project withdraws it from the other relay's Inbox and keeps the project here. When that relay cannot be asked at all, because it is no longer paired with this one or runs an OAR without moves, **Cancel move** asks you and then ends the move here alone; it used to stay moving for good. It is never done while that relay only does not answer, nor for five minutes after its owner pressed **Accept**; after such an **Accept** the question warns that the project may end up on both relays.
- **Project warnings.** A project now warns about a slice in progress with no activity for its stale days, one implemented and not verified for as long, a commit check that failed or is still pending, a verified commit that is no longer on the target branch, a slice in progress that depends on one not verified (a dependency that was dropped or no longer exists does not warn), and a session that runs while the project is paused. The Projects list shows the count on each row; a project's page shows it on its head and a badge on each slice that has any, with what each warning says. Agents see them in `list_projects` and `read_project`, and a `project_changed` subscription is told of each new one once. A verified commit is checked again about daily for 30 days in the verifying session's checkout; when it is gone from the target branch the slice stays verified and warns.
- **Project usage.** A project's page has a **Usage** part: the tokens and cost of the turns its sessions ran, in all, per milestone, per slice (with those **Without a slice**) and per week for the last eight weeks since counting began, and each relay's share. A paired relay that sleeps shows its last known values and their time. Subscription costs read as estimates, and a Grok cost says it cannot be told apart from one on an API key. A turn split across slices or weeks counts once in each line it touched and once in the totals, so the lines' turns may add up to more than the total, while tokens and cost add up. Counting starts with this version; earlier turns are not counted. Agents get the same for this week and the last in `read_project`.
- **Standing rules for a project.** A project's settings have a **Standing rules** box, up to 4,000 characters, with a counter. Every session on the project gets the rules once, in its first prompt (or the first after it was set to the project, the first of a new session of its provider, such as a fresh one after a failed resume, and the first in the session OAR continues after a compaction), quoted as your words, on every provider, Claude Cloud included. Characters that never show are dropped from them. A session that is running already when you change them does not get them again; it reads the current rules with `read_project`. A session on a paired relay's project gets them from a copy of that relay's rules, read when that relay last answered and read again in the background when older than a minute. A compaction the CLI makes inside its own session, on any provider, may drop the rules; they come again only in the session OAR continues after a compaction, and a Claude Cloud session cannot read them again. Agents cannot change the rules.
- **Agents can propose a rule.** An agent can propose a standing rule, also for a paired relay's project. It waits for you as a **Rule · waits on you** card in the Inbox with **Add**, **Edit and add** and **Dismiss**; nothing changes before you answer, and each answer is kept in the project's changes. At most 10 proposals wait per project and 3 per session.
- **An import of a subfolder reads only that folder.** When the folder you import is a subfolder of its git repo, the import's agent reads only that folder, today and in its history: git shows it only the commits that change the folder, and of each only the folder's part. A file elsewhere in the repo cannot be read, searched or even found out to exist, and a commit that changes only other folders does not show at all: none of its message, author, date or files. Of the rest of the repo the agent still sees the names of its branches and tags, the commit each one points to (its hash), which of the commits it can name comes before which (`git merge-base --is-ancestor`, `git branch --contains`), and the authors of the folder's commits as the repo's `.mailmap` names them; and for a commit whose full hash it knows, an empty `git show` tells it the commit lies outside the folder. It names a commit by its full hash, `HEAD`, or a branch or tag name, with `~N`, `^N` or a range after it. Its git commands get only the environment variables they need, and list only the files git tracks.
- **Parked milestones.** An agent can park a milestone to set it aside for later, and unpark it again, with the right to close, park and unpark milestones. A parked milestone counts nowhere: its slices are left out of the project's progress, it is never the current milestone, and an agent asking for the next slice is not given one of them. Its slices do not warn as stale. It cannot be closed while parked. The project's page shows **parked** in the milestone's head, and its changes say who parked and unparked it. A relay on an older OAR leaves a park out, and refuses a project with a parked milestone that moves to it.
- **Reopen a verified slice.** A verified slice on a project's page has **Reopen**, for you only. It asks whether the slice goes back to in progress or to implemented, and why. The slice loses its verified commit and its commit check, and the project's history keeps both with your reason, which the slice's history line shows. The daily check of the old commit stops, and a later verify checks its own commit. A slice that changed meanwhile is not reopened; the page says so and shows it as it is now. Agents and paired relays cannot reopen a slice.
- **See what runs on a project's page.** A slice in progress shows a small spinner while a session works on it, on this relay or a paired one. Each milestone shows a spinner while one of its slices does, a green check once it is closed or all its slices that are not dropped are verified, and its own progress bar, folded or not. The marks come and go as turns start and end; a paired relay's sessions update on **Refresh**. With reduced motion the spinner is a still dot, and the marks never shift the row.
- **Fold a slice on a project's page.** Every slice starts folded to its state, key, title, "waits on you" and owner session; a tap on its head, or Enter or Space, shows its commit, commit check with **Check again**, warnings, note, links and **Reopen**. This browser remembers the slices you unfolded, per relay and project, across reloads and later visits. A folded slice whose commit check failed, or that waits on you, shows a **!** in its head.

### Fixed

- **Sessions get the note naming their project.** A session that works on a project now gets the note naming its project, milestone and slice with its first prompt also when its worker takes prompts over its own connection; before, such a session got no note.
- **Projects stays open when you come back.** Switching to another app and back, or the connection dropping and returning, no longer closes Projects or the project you have open; the page updates in place with the same milestones open. Inbox and Status stay open the same way. One tap on **Projects** always opens it, and its button shows when it is open. A tap anywhere on a project's row opens it, and Back goes from a project to the list, then to where you came from, also when pressed right as the project's page closes.
- **"Open there" opens the project.** A paired relay's project in the Projects list now has its own **Open there**, which opens that project's page on its relay instead of that relay's last session. The same goes for a project that moved to another relay. A link to a project's page also works on its own: add `?project=<project id>` to the relay's address. A link naming no project here, such as `?project=.`, opens the list and says so.
- **The sidebar's buttons fit on a phone.** On a phone, Status, Inbox and Projects are icons (📋, 📥, 📁), each a full finger's width, with the Inbox count on its icon, and New Chat says New, so the row fits on one line, down to a 320 px wide phone at the largest text size. **⬇** (Install app) is as large a target as the others. A wider screen shows each icon with its word; the list's own width sets the form, so on a computer the row stays on one line: a list too narrow for all the words says **+ New**, and narrower still shows the icons, as on a phone.
- **The session list narrows further on a computer.** Drag its edge down to the width where only the buttons fit; on the way the edge catches gently where **+ New Chat** with all the words just fits, and where **+ New** does, so those widths are easy to hit. Once caught, the edge holds until you move a little further away, so a hand resting near the catch does not make the list flicker. A list caught at one of those widths stays on it as the Inbox count grows or shrinks, also the next time you open the app (up to half the window). A drag that ends anywhere else lets it go and the list stays where you left it, as it does when a window resize or a zoom moves the width off the catch. A width saved earlier still loads as it was, within the new limits.
- **The sidebar follows a resize at once.** A window resized across the phone width switches the session list at once, also back and forth, instead of easing over; and the list's buttons take their form also when the Inbox cannot be read.
- **Home relay says why more exactly.** A paired relay that has no key with this relay yet is listed as having none yet, and one that runs an OAR from before keys as too old, instead of "it no longer takes this relay's key".
- **Back and Refresh stay in reach on a project's page.** **← Projects** and **Refresh** stay at the top while the page scrolls under them, on the theme's own background, with a soft edge once something is beneath them; on a phone or a window up to 680 px wide each is a full finger's size.
- **Leaving Projects shows the session again.** Leaving Projects with Back or with its button now shows the session's conversation again; before, the Projects list stayed drawn over it.

### Upgrade notes

- **Two database updates run at the first start** (migrations 0049 and
  0050). They only add things: a table for the moves that wait for your
  **Accept**, two columns of the moves (the reason given with a **Refuse**,
  and how long an **Accept** holds a move open), and two tables for project
  usage. Nothing that is there already is changed. There are no new packages
  and the runtime dependencies are unchanged, so nothing is reinstalled.
- **The update into 0.9.36 is run by 0.9.35's updater**, the **Update**
  button and `oar update` alike: `npm install -g --ignore-scripts
  @oar-sh/oar@0.9.36` with the npm the relay finds, then a relay restart, as
  before.
- **Project usage counts from this version on.** Turns run before the update
  are not counted.
- **A paired relay that still runs 0.9.35** takes a project moved to it at
  once, without an **Accept**, as before; the list of relays to move to says
  so. It leaves a park out, and refuses a project with a parked milestone
  that moves to it.

### Downgrade notes

Going back to 0.9.35 is safe: `oar update --to 0.9.35` or `npm install -g
@oar-sh/oar@0.9.35` (in a git checkout: `git checkout v0.9.35`, `npm ci`,
then a relay restart). 0.9.35 starts on the updated database as it is: it
ignores the new tables and columns and leaves them alone. What changes back:

- **Finish or discard project imports first.** 0.9.35 has no imports. A
  draft an import made shows in **Projects** as a plain draft, with no
  **Confirm** or **Discard**, and its key stays taken. The import's session
  runs on as an ordinary agent session, without an import's limits. Back on
  0.9.36 the draft has its **Confirm** and **Discard** again.
- **Unpark a parked milestone, or finish it, first.** 0.9.35 shows a parked
  milestone like an open one, without the **parked** mark. Its slices count
  in the project's progress again, and an agent asking for the next slice
  may be given one of them. An agent cannot park or unpark: a call that only
  parks or unparks is refused with "update_project needs something to do:
  create, name, goal, milestones, slices or close_milestone", and a park in
  a call that does more is left out. Back on 0.9.36 the milestone is parked
  again.
- **Usage is not counted under 0.9.35.** A project's page has no **Usage**
  part, and turns run under 0.9.35 are never counted, also not after going
  forward again. What was counted before stays in the database and shows
  again on 0.9.36.
- **Standing rules are kept, not given.** 0.9.35 does not put a project's
  rules into a session's first prompt; agents still read them with
  `read_project`. A rule an agent proposed has no card under 0.9.35 and
  waits; back on 0.9.36 its card shows again.
- **Answer a move that waits for your Accept first.** 0.9.35 cannot show or
  take it. The relay the project comes from asks about the move, hears that
  this relay does not know it, and ends it: the project stays there and
  takes writes again, and nothing lands here. Back on 0.9.36 its card shows
  again, and **Accept** then only withdraws it.

## [0.9.35] — 2026-12-04

Highlights: projects. A project holds milestones and slices, and the
sessions that work on it. Agents read it, take the next slice, and mark
their work implemented and verified, with the commit checked. You see it
all in **Projects** in the sidebar, and on each project's page. A project
can move to a paired relay, and a paused project holds new agent sessions
until you allow them. Your own messages now get dots beside the
scrollbar.

### Added

- **Your messages beside the scrollbar.** Each message you sent gets a dark green dot beside the scrollbar, next to the day and compaction dots; hovering a dot shows how the message starts, and messages close together share one dot. The dots now also move while a reply is being written, instead of only when the turn ends.
- **Agents can work with projects, on this relay and on paired relays.** With `relay_tool` an agent lists and reads the projects, picks the next ready slice, and moves slices through the plan: claim, implement, and verify another session's work, with the commit checked in its own checkout when the project has a repo. These steps show no approval card, also in ask or plan mode; drafts stay out of its view and archived projects out of its list. A paired relay's projects are open to a session once you mention that relay in it (`@name`); a session that works on a project of a paired relay reaches that project without a mention. A paired relay set to **read** in Settings → Relays lets this relay's agents read its projects, not change them. When a paired relay cannot be reached, a slice update that needs none of your leave waits on this relay and is delivered there in order once that relay is back; until then it is not counted as done, and the agent hears if it was refused there.
- **A commit check that could not answer yet is run again.** When a verified slice's commit could not be checked at the time (the verifying session had no checkout, or had not fetched the branch yet), the verifying session's relay checks it again in the same checkout every hour, for a week counted from when the project's relay took the verify, and the project shows the first real result. A failed result keeps the slice verified but no longer counts it in the progress.
- **A Projects view.** **Projects** in the sidebar lists this relay's projects and each paired relay's, with state, current milestone, progress and pending commit checks; a paired relay's are read-only, with **Open there**. A session group can be attached to a project of this relay from its menu, and the group then shows the project's progress under its name.
- **Three new agent rights for projects.** **Create projects**, **Plan milestones and slices** and **Close milestones** sit next to **Create session groups** in Settings → Relays → Agent sessions, each **Ask** (a card on the agent's turn) or **Always allow**. Without your leave nothing is written. Pausing, archiving, deleting, the repo and the rights themselves stay yours.
- **Slices you verify yourself.** On a slice marked "owner verifies", an agent's "verified" now puts a **Verify · waits on you** card into your Inbox, with the agent's note, commit and commit check shown as plain text. **Verify** sets the slice verified by you; **Reject** asks for a note and sends it back to in progress. Only you can answer it, and the agent that asked is told your decision when it runs on that relay. A paired relay's Inbox shows the card read-only, with **Open there**.
- **Agents can watch a project.** An agent subscribes to `project_changed` for one project and is woken when a slice changes state, a milestone is closed, or the project is paused or resumed, here or from a paired relay. The message names keys, ids, the old and new state and who made the change, never a title or a note. Deleting the project ends the subscription, with a last message saying so.
- **A project session knows its slice from the start.** A session that works on a project gets a short note with its first prompt, for the model only: the project, milestone, slice and state, and the project's relay. It is not stored, so the conversation shows the prompt as you wrote it.
- **Cards filed under their slice.** Asks, questions and plan cards a session makes while it works on a project are filed under that slice when they are made, and stay there when the session moves on.
- **A project can move to a paired relay.** It goes over whole, in one step, history and verifications included, and only at your request. While it moves, agents still read it; an update an agent makes then waits and lands once where the project ends up, and other writes are refused until the move settles. Afterwards the old relay points to the new one, and sessions that work on the project follow it there, with the cards they filed under it. Agents that watched the project get a last message naming the new relay. When the other relay refuses it, or cannot be reached when the move starts, the project stays where it was. A move is at most 16 MiB.
- **A page for each project.** A project's name in the Projects view, or its line under a session group, opens its page: the milestones with each slice's state, owner session, commit and commit check (with **Check again** while it could not answer), what waits on you (Verify and Reject, and the sessions' cards), the sessions that carry the project here and on paired relays, and the changes since your last visit.
- **Project settings on its page.** A project's page has a **Settings** fold: name, goal, key, state (with a pause date and note), repository and branch, and when it counts as stale. A save sends only what you changed, and when the project changed meanwhile the page shows the new values instead of overwriting them. A new repository or branch withdraws the Verify cards waiting on you, and the page asks first. **Archive** and **Unarchive** sit there too.
- **Moving a project from its page.** **Settings → Home relay** lists the paired relays that can take the project and says why the others cannot; **Move** asks first. While it moves, the page says where to and since when, and why it waits once the other relay has not answered for an hour. **Resolve now** asks the other relay what became of the move, and cancels it when the project never arrived there.
- **A paused project holds new agent sessions.** An agent's new session on a paused project waits for your **Allow** on a card on its turn; **Deny** refuses it and creates nothing. Your own New Chat, sessions continued after a compaction or restart, and moving a session to the project are not held. The pause is a hold for your agents, not a security boundary.

### Fixed

- **The Empty queue menu item is easier to tap.** Its tap area is now full size on a phone, on a phone held sideways and on the desktop.

### Upgrade notes

- **Five database updates run at the first start** (migrations 0044 to
  0048). They only add things: the project tables, the cards filed under a
  slice, the queue of updates for paired relays, and the moves. They add one
  column to the conversations (the project a session works on) and one to
  the event subscriptions (the project a subscription watches). Nothing
  that is there already is changed. Runtime dependencies are unchanged.
- **The update into 0.9.35 is run by 0.9.34's updater**, the **Update**
  button and `oar update` alike: `npm install -g --ignore-scripts
  @oar-sh/oar@0.9.35` with the npm the relay finds, then a relay restart, as
  before.
- **A paired relay that still runs 0.9.34 has no projects.** Its line in
  **Projects** reads *unavailable (OAR too old)*, **Settings → Home relay**
  says it cannot take the project (a move to it is refused, and the project
  stays where it is), and an agent's project actions on it are refused, saying that
  relay runs an older OAR. Sessions, groups and everything else between the
  two relays work as before.

### Downgrade notes

Going back to 0.9.34 is safe: `oar update --to 0.9.34` or `npm install -g
@oar-sh/oar@0.9.34` (in a git checkout: `git checkout v0.9.34`, `npm ci`,
then a relay restart). 0.9.34 starts on the updated database as it is: it
ignores the new tables and columns and leaves them alone. What changes back:

- **Projects are out of sight, not gone.** 0.9.34 has no Projects view, no
  project page and no project actions in `relay_tool`. The projects, their
  history, the sessions' project and the filed cards stay in the database.
  A card made under 0.9.34 in a session that works on a project is still
  filed under its slice. Back on 0.9.35, they are there again.
- **Updates waiting for a paired relay stay waiting.** 0.9.34 does not
  deliver them. Back on 0.9.35 they go out at its start, in order; one that
  has waited more than 14 days is dropped instead, and the session that made
  it is told.
- **Settle a move before going back.** A move that has not settled stays
  open under 0.9.34, and nothing asks the other relay about it. Back on
  0.9.35 the move is taken up again at its start and settled as usual.
  Resolve or finish a move first if you can.
- **A paused project no longer holds agent sessions** under 0.9.34; there
  is no card, and the session starts.

## [0.9.34] — 2026-12-03

Highlights: agents can make session groups when you allow it. When an agent
names a group that is not there yet, its turn shows a card (**Allow once**,
**Allow for this session**, **Always allow**, **No**), and **⚙️ Settings →
Relays → Agent sessions** holds that right and lists the sessions you allowed.
An install with npm 11 now gets the dependency tree the release was tested
with.

The locked npm install policy and the release shrinkwrap are the work of [d2x](https://github.com/d2x).

### Added

- **Agents can make session groups when you allow it.** An agent that starts a session or moves one with `relay_tool` may name a group that is not there yet; the group is made only with your leave, and goes once its last session leaves it. Without your leave nothing is created, started or changed, and the agent is told why. Joining a group that is already there needs nothing. A paired relay that runs an older OAR makes no groups for agents, and the agent hears that.
- **A card with four answers.** When an agent wants to make a group, its running turn shows a card: **Allow once** (that one group), **Allow for this session** (this conversation's agents from now on), **Always allow** (every agent on this relay) or **No**.
- **Agent rights in Settings → Relays → Agent sessions.** **Create session groups** is set to **Ask** or **Always allow** there, and the sessions you answered **Allow for this session** are listed, newest first, each with **Revoke**.

### Changed

- **An install with npm 11 gets the dependency tree the release was tested with.** The npm package now carries an `npm-shrinkwrap.json`, so `npm install -g @oar-sh/oar` (the oar.sh installers, `oar update`) installs exactly the tested versions, dependencies of dependencies included. npm 12 ignores that file; there OAR's own dependencies stay at their exact versions, as before.
- For contributors: the repository's npm settings hold new dependency versions back for 21 days and refuse git and tarball dependencies and install scripts (npm 11.15.0 or newer; see `DEVELOPING.md`).

### Upgrade notes

- No migration and no new table: 0.9.34 runs on a 0.9.33 database as it is.
  The groups right lives in what is there: its level in the app setting
  `remote_relay_agent_right_levels`, each **Allow for this session** as a
  row of the conversation's relay unlocks (`right:groups`). Runtime
  dependencies are unchanged.
- **The update into 0.9.34 is run by 0.9.33's updater**, the **Update**
  button and `oar update` alike: `npm install -g --ignore-scripts
  @oar-sh/oar@0.9.34` with the npm the relay finds, then a relay restart, as
  before. With npm 11 that already installs the tree in the release's
  shrinkwrap. npm 12 ignores the shrinkwrap: OAR's own dependencies are
  installed at their exact versions and theirs at the newest versions their
  ranges allow, as with 0.9.33.
- **A paired relay that still runs 0.9.33 makes no groups for agents.** A
  session an agent starts there lands in no group, and the agent is told so;
  moving a session there into a group that relay does not have is refused,
  and nothing is changed. Joining a group that is there works as before.

### Downgrade notes

Going back to 0.9.33 is safe: `oar update --to 0.9.33` or `npm install -g
@oar-sh/oar@0.9.33` (in a git checkout: `git checkout v0.9.33`, `npm ci`,
then a relay restart). 0.9.34 adds no migration and no table. What changes
back:

- **0.9.33 keeps the stored rights and ignores them.** The **Create session
  groups** level stays in the database, and each **Allow for this session**
  stays beside the conversation's relay unlocks. 0.9.33 shows them nowhere
  (not in Settings, not in `list_relays`), does not count them as an
  unlocked relay (a locked relay stays locked), and removes them only
  together with that conversation's unlocks. Back on 0.9.34, the level and
  the allowed sessions are there again.
- **Agents make no groups on 0.9.33.** An agent that starts a session
  naming a group that is not there gets the session in no group, with a note
  that only you make groups; no card is shown, whatever the stored level.
  Groups agents made on 0.9.34 stay; 0.9.33 too lets one go once its last
  session leaves it.

## [0.9.33] — 2026-11-27

Highlights: Copilot turns work again on Copilot CLI 1.0.113 and 1.0.114,
OpenAI-key sessions included, and Copilot now needs 1.0.113 or later. The web
UI loads only from its own relay: marked, KaTeX and highlight.js come with
OAR instead of from CDNs, a Content-Security-Policy keeps the page on its own
origin, and a picture an agent links from another site is a link instead of
being loaded. A crafted link can no longer make the page load scripts from
another site. Updates run no install scripts, and on Termux, 32-bit ARM and
FreeBSD an update checks for its build tools first and no longer leaves an
install the relay cannot start on.

The supply-chain hardening in this release (the page policy, the bundled
libraries, the template serving fix, the remote media placeholders, CI, the
update without install scripts, the test reporter) is the work of
[d2x](https://github.com/d2x). Thank you!

### Changed

- The web UI no longer loads marked, KaTeX (with mhchem) or highlight.js from jsDelivr and cdnjs: the same files, at the same versions, come with OAR and are served by the relay, each with an integrity hash. Markdown, code colours and formulas now work without internet access in the browser. The browser caches them for good: their paths carry the version.
- Pictures and videos an agent links from another site no longer load by themselves. In a chat they show as a link; in **🖼️ Media** they are a 🌐 tile with the site's name, and the viewer offers **Open on <site>** and **Copy link**. Uploads, generated images, local files and `data:` images are unchanged.
- **Updates run no install scripts.** `oar update` and the Update button install with `--ignore-scripts`; no dependency of OAR needs one. Where better-sqlite3 ships no prebuilt binary (Termux, 32-bit ARM, FreeBSD), the relay still builds it after the update with npm's own node-gyp; it no longer downloads node-gyp through `npx` when that is missing, and says how to install it instead (`npm install -g --ignore-scripts node-gyp`, then `oar build-native`).
- **An update there no longer leaves an install the relay cannot start on**, unless reinstalling the running version fails too. Before installing anything, `oar update` and the Update button check for node-gyp, Python 3, make and a C++ compiler, and when one is missing they refuse with what to install; the relay runs on unchanged. When the build fails anyway, the new version keeps the binding the relay runs on if it comes with the same better-sqlite3; otherwise the running version is installed again, with its binding, and the update says it was not kept. Should reinstalling the running version fail too, it says so and names `oar build-native`.
- **Copilot needs Copilot CLI 1.0.113 or later.** The Copilot SDK groups its session options since 1.0.113, and OAR now sets sessions up only that way. With an older CLI, a Copilot, OpenAI (BYOK) or OpenAI Image turn fails with a message that names its version and says to update the Copilot CLI; model discovery and the session import stop with the same message. A CLI newer than 1.0.114 is used too, and the worker log notes when a worker starts that OAR was not checked against it.
- **For contributors:** `npm test` prints only failing tests and a summary, with a progress line while it runs (`npm run test:verbose` shows every test). CI pins its GitHub Actions to commit SHAs, runs with a read-only token and keeps no stored credentials, and runs on Node 24.

### Fixed

- Copilot turns work again on Copilot CLI 1.0.113 and 1.0.114, sessions with an OpenAI key included.
- A relay start that finds an agent SDK ready no longer writes an empty SDK status row to the database. A database written only by a start then looked like real work beside another database file, and the relay refused to start.

### Security

- **The page loads, frames and connects to its own origin only.** The app shell (and `/shared/…` pages) now send a Content-Security-Policy that names no host, so it works the same on an IP address, a single-word host name, self-signed HTTPS or a path prefix. A picture URL chosen by an agent can no longer send data to another site just by being shown (see above).
- **The relay serves its page only through the app's own routes**, and the page no longer takes a base path from the address that names another host. Before, a crafted link to a relay could make the page load its scripts from another site. Updating is recommended.


### Upgrade notes

- No migration and no new setting: 0.9.33 runs on a 0.9.32 database as it
  is. Runtime dependencies are unchanged; the one new package,
  `@highlightjs/cdn-assets`, is a devDependency that only a git checkout
  installs (`npm ci`).
- **Copilot CLI 1.0.113 or later is required** for Copilot, OpenAI (BYOK)
  and OpenAI Image chats. Update it before or right after the update:
  **Update** in **⚙️ Settings → Providers → Copilot**, or `copilot update` on
  the relay host. The relay finds the new CLI without a restart.
- A reverse proxy or tunnel that rewrites or injects into JavaScript
  responses now breaks Markdown rendering: every library the page loads is
  checked against its integrity hash. Pass them unchanged.
- **The update into 0.9.33 is still run by 0.9.32's updater**, the **Update**
  button and `oar update` alike: it installs with `npm install -g` without
  `--ignore-scripts`. No package OAR installs has an install script, so none
  runs either way. On Termux, 32-bit ARM and FreeBSD, 0.9.32 then builds the
  SQLite binding as before (with npm's node-gyp, or one it fetches with
  `npx`), with no check beforehand and no way back: when the build fails, the
  relay runs on until its next start, which stops and asks for
  `oar build-native`. 0.9.33's `oar build-native` fetches no node-gyp; where
  npm has none, run `npm install -g --ignore-scripts node-gyp` first. The
  check for build tools, `--ignore-scripts` and keeping a startable install
  apply from the first update 0.9.33 runs itself (the next release, or going
  back).
- On Termux, 32-bit ARM and FreeBSD, an update run by 0.9.33 is refused
  until node-gyp, Python 3, make (`gmake` on FreeBSD) and a C++ compiler are
  installed. A host that relied on 0.9.32's `npx` download of node-gyp
  installs it once with `npm install -g --ignore-scripts node-gyp`.

### Downgrade notes

Going back to 0.9.32 is safe: `oar update --to 0.9.32` or `npm install -g
@oar-sh/oar@0.9.32` (in a git checkout: `git checkout v0.9.32`, `npm ci`,
then a relay restart). 0.9.33 adds no migration, no setting and no stored
Copilot field: it builds the grouped Copilot options when a session starts
and stores them nowhere. What changes back:

- **Copilot breaks again on Copilot CLI 1.0.113 and later.** 0.9.32 starts
  the Copilot runtime the old way, which these CLIs refuse: every Copilot,
  OpenAI (BYOK) and OpenAI Image turn fails, and model discovery and the
  session import fail too. Only a Copilot CLI of 1.0.112 or older works with
  0.9.32, and 0.9.33 refuses that one again.
- **`oar update --to 0.9.32` is run by 0.9.33**: with `--ignore-scripts`, and
  on Termux, 32-bit ARM and FreeBSD with the check for build tools first.
  When 0.9.32's binding does not build, 0.9.33 keeps the binding the relay
  runs on, since both releases come with better-sqlite3 13.0.3, and 0.9.32
  starts on it. Updates after that are run by 0.9.32 again, without that
  check or a way back. With `npm install -g @oar-sh/oar@0.9.32` instead, run
  `oar build-native` afterwards on Termux, 32-bit ARM and FreeBSD.
- **The page loads marked, KaTeX and highlight.js from jsDelivr and cdnjs
  again**, without a Content-Security-Policy beyond `frame-ancestors`, and
  pictures and videos an agent links from another site load again, in the
  chat and in **🖼️ Media**. Files 0.9.33 left in the browser's caches under
  `vendor/` are never asked for.
- **SDK status:** a 0.9.32 start that finds an agent SDK ready may write an
  empty status row again; 0.9.32 reads a missing row as empty, so nothing
  stored by 0.9.33 is misread.

## [0.9.32] — 2026-11-21

Highlights: a Claude turn whose Claude Code went silent (for example a
request stuck after the computer woke from sleep) no longer holds the chat:
it ends after 10 minutes, 30 while a tool runs, and a Stop that Claude Code
ignores frees the chat a minute later. Claude's weekly and Fable bars no
longer vanish after a turn that could not read them all, and Claude turns no
longer scan every transcript when they end. 🔥 Active sessions only takes a
window you choose, from 1 minute to 24 hours. The Inbox gets Unanswered,
This relay, groups and fold-all, and it and 📓 no longer jump while you
read them. Grok chats keep their text apart around tool calls, their first
relay tool call works, and tool results up to 64 KB arrive whole.
`relay_info` answers a summary; Settings → Previews sets how many previews
can be live.

### Added

- **🔥 Active sessions only: a window you choose.** While 🔥 is on, a
  slider under the sidebar's filter sets how recent a session's last
  activity has to be for it to show: 1, 2, 5, 10, 15 or 30 minutes, or 1,
  2, 4, 8, 12 or 24 hours. It starts at 5 minutes, as before, and is
  remembered per browser. Working sessions and sessions with a card waiting
  for you show whatever it is set to. The list, the count on the button and
  its tooltip follow the slider at once.
- **Inbox: Unanswered, This relay, groups and fold-all.** Two new filters
  sit next to All / Mine / Agents: **Unanswered** hides what was answered
  in the last day, **This relay** hides the paired relays. Within each
  relay the questions are split by the group of their session, one
  sub-heading per group by name, "No group" last, and **Groups ▾** shows
  only the groups you tick. **➖** folds every card to one line (kind,
  urgent, age, the question's first line, the session), **➕** opens them
  again, and each card, relay and group has its own **›**. A session's 📓
  list has **Unanswered** and **➖** too. Filters and folds are kept across
  reloads (the old Mine / Agents choice carries over). A paired relay shows
  its groups once it runs 0.9.32.
- **Previews: you set how many can be live.** Settings → Previews has a
  slider at its top, **Maximum live previews**, from 0 to 128. It was 8
  unless `previews.maxLive` in `config.json` said otherwise, and changing
  that took a restart; the slider applies at once. It starts at the value
  in force (8, or your `previews.maxLive`). Lowering it closes nothing: new
  previews are refused until fewer are live. 0 means no new previews, and
  `previews.maxLive: 0` now means the same instead of 8. Only you can
  change it; agents cannot.

### Changed

- **`relay_tool`: `relay_info` answers a summary.** It listed every model
  of every provider twice, every session group and every recent folder: 20
  KB and more on a relay with many models, which costs every agent that
  calls it and is more than the Grok CLI passes on in one tool result. It
  now answers, per provider, the default model, the efforts that model
  takes and how many models there are; the 15 session groups with the
  latest activity and how many more there are; eight recent folders.
  `provider: "<name>"` lists that provider's models and efforts, and
  `verbose: true` returns everything as before. An unknown provider is
  refused with the list of names. Agents and scripts that read the model
  lists from a plain `relay_info` need one of the two arguments. The
  calling relay builds the answer, so the same holds toward a paired relay
  that still runs 0.9.31.
- **`relay_tool` results are compact JSON.** The same fields without
  indentation, about a third smaller.
- **Grok: OAR names itself `oar` to the Grok CLI.** The client name it
  gives the CLI when a session starts was still `copilot-remote-grok`.
  Nothing else changes; it only shows where the CLI logs or lists its
  client.

### Fixed

- **Claude: a turn whose Claude Code went silent no longer holds the chat
  for good.** After 10 minutes without a sign of life from Claude Code (30
  while a tool runs), the relay asks it to interrupt the turn, and stops it
  when the turn has not ended a minute later. The turn fails with a note
  that says how long the silence was (`relay.claude-turn-stalled`), the
  next message starts Claude Code again on the same session, and messages
  that were steered into the silent turn go back to the queue and run (when
  Claude Code ended the turn but keeps the session's background tasks and
  opens no turn for them, they show as stopped, with **Resend**).
  Before, such a turn stayed "running" until you pressed Stop (seen after a
  computer woke from sleep). An open question, a compaction, a `relay_tool`
  wait, an announced API retry and the time the computer slept are not
  counted as silence. This also covers Claude API and DeepSeek chats.
  `OAR_TURN_STALL_MODEL_MS` and `OAR_TURN_STALL_TOOL_MS` set the two
  windows; `0` switches one off.
- **Claude: Stop now frees the chat when Claude Code does not end the
  turn.** Claude Code confirms a Stop at once, but a stuck turn never
  ended: the reply was shown as stopped, and every later message stayed
  queued behind it. A minute after a Stop that did not end the turn, the
  relay stops Claude Code, and the next message starts it again on the
  same session. Its background tasks end with it.
- **Claude: a message sent to a Claude Code that hangs between turns no
  longer fails, and no longer makes every later message fail.** When Claude
  Code says nothing at all after a message reached it, the relay stops it
  after 5 minutes and runs the message on a newly started one; before, the
  message failed and the hung Claude Code stayed.
- **Claude on Windows: stopping Claude Code also ends what it had
  started.** When the relay stops a Claude Code that does not react,
  commands it was still running (a build, a dev server) end with it instead
  of running on.
- **Claude's weekly and Fable bars no longer vanish.** A Claude turn whose
  read of the plan limits timed out, or whose answer left some of them out,
  replaced the bars of the turn before: the Plan usage card then lost the
  Fable bar, or every bar, and said the session ran without plan limits.
  Now a bar the last turn did not report stays, with a note saying how old
  it is, until its window resets or a later reading replaces it. A reading
  that says the login has no plan limits, or is another plan, replaces the
  bars at once. A card without bars says why instead of blaming an API key.
- **Claude turns no longer scan every transcript when they end.** Reading
  the plan limits after each Claude turn also had Claude Code scan all
  transcripts of the last seven days for "What is driving usage". With
  large transcripts that took longer than the 10 seconds a turn waits, so
  the limits were lost, and it loaded the machine on every turn. The limits
  are now read without the scan. At most every half hour the relay has one
  Claude worker run the scan in a Claude Code process of its own, so no
  session waits for it; the card keeps the last result for up to an hour.
- **The Inbox and 📓 no longer jump while you read them.** When the list
  updates (a new question, one answered elsewhere, the minute's refresh, a
  paired relay's change), the card you are reading stays where it is: a
  question added or answered above it no longer moves it by a whole card.
  Opening an answer box on a phone (the keyboard opens) no longer throws the
  Inbox to another place or to its end. While the pointer or the focus is
  in the 📓 list, it no longer moves when the header above it changes; it
  is placed again once you leave it. In the transcript, a 📓 line above
  you that changes (pending to "Answered: …") no longer moves the text you
  read.
- **Grok: the text before and after a tool call is no longer glued
  together.** A reply that opened with a sentence, ran tools and then
  answered came out as one run ("…relay discovery.[report] …"). The parts
  are now separated by a blank line, as in Claude and Copilot chats.
- **Grok: the first relay tool call of a new chat no longer fails.** The
  Grok CLI connects its MCP servers in the background, and a prompt sent
  right away told the model that the relay's server was still connecting;
  its first `relay_tool` or `preview` call then failed and only a retry
  worked. The first prompt now waits until the relay's server is connected
  (10 seconds at most), and tells Grok the names its CLI wants,
  `oar__relay_tool` and `oar__preview`.
- **Grok: long tool results arrive whole.** The Grok CLI cuts a tool
  result at 20,000 bytes and saves the rest to a file. OAR now starts it
  with a limit of 65,536 bytes (`GROK_MAX_MCP_OUTPUT_BYTES`); a value in
  the worker's environment wins (under tmux: the tmux server's or your
  login profile's, see
  [configuration](docs/configuration.md#environment-variables)).
- **Grok usage: the card says why there is no plan quota.** It said only
  that no live data was there. It now names the reason: Grok is not logged
  in on this relay, xAI refused the request for this login (most likely no
  subscription, or an expired login), the request failed or timed out, or
  xAI answered in a format OAR does not know, with the time it last tried.
  The cost and tokens of your turns are shown as before.
- **A session that has just started no longer shows as running old
  code.** For up to a minute after a session's first message, `relay_tool`
  (`worker.stale`), the status and About counted its worker as "on other
  code", because the relay did not yet know which build it runs. A worker
  counts only when it runs another build, or says nothing about its build
  after it had the time to. The relay also learns the build sooner: a step
  of the worker's start no longer wipes what the worker had just reported.

### Upgrade notes

- No migration: 0.9.32 runs on a 0.9.31 database as it is.
- One new setting, `preview_max_live` in `app_settings`. It is written only
  when you save the **Maximum live previews** slider, and from then on it
  wins over `previews.maxLive` in `config.json`; until then the limit is
  `previews.maxLive`, or 8 without it, as before. `previews.maxLive: 0` now
  means no new previews; before it meant 8. If your `config.json` has it,
  remove it or put a number there to keep previews working.
- On Claude, Claude API and DeepSeek chats, `OAR_TURN_STALL_MODEL_MS`
  (default 10 minutes) and `OAR_TURN_STALL_TOOL_MS` (default 30 minutes) now
  end a quiet turn; before, they only set when it was logged. `0` switches
  that window off ([configuration](docs/configuration.md#environment-variables)).
- Agents and scripts that read model ids or efforts from `relay_info` pass
  `provider: "<name>"` (one provider) or `verbose: true` (everything, as
  before); a plain `relay_info` now gives per provider only the default
  model, its efforts and how many models there are. `relay_tool` results
  are the same JSON without indentation.
- Grok workers start the Grok CLI with `GROK_MAX_MCP_OUTPUT_BYTES=65536`
  unless the worker's environment has `GROK_MAX_MCP_OUTPUT_BYTES` or
  `MAX_MCP_OUTPUT_BYTES` already.
- The stored Claude plan usage of 0.9.31 is read as it is; the first
  Claude turn after the update keeps its bars as described above.
- No dependency changes: `npm ci` after a pull in a git checkout installs
  nothing new.
- The Inbox's Mine / Agents choice carries over: the first load in a
  browser moves it into the new Inbox view and removes the old key.

### Downgrade notes

Going back to 0.9.31 is safe: `oar update --to 0.9.31` or `npm install -g
@oar-sh/oar@0.9.31` (in a git checkout: `git checkout v0.9.31`, `npm ci`,
then a relay restart). 0.9.32 adds no migration and writes nothing to the
database that 0.9.31 cannot read; a turn that failed as stalled keeps its
note. What changes back:

- **Previews:** 0.9.31 does not read `preview_max_live`; the row stays and
  does nothing. The limit is `previews.maxLive` again (8 without it, and
  also 8 for `previews.maxLive: 0`), read when the relay starts. Previews
  already live stay until closed. Going up to 0.9.32 again brings back the
  saved slider value.
- **Claude plan usage:** 0.9.31 shows the stored snapshot as it is, with
  every bar in it: also a bar kept from an earlier turn (without the note
  on its age), and one whose window has reset, until the next Claude turn
  replaces the snapshot. From then on a turn that reads only some of the
  limits replaces the bars again, and every Claude turn runs the transcript
  scan again when it ends. A card without bars again says the session
  authenticates with an API key or a third-party provider, also when the
  stored reading is one whose read of the plan limits failed or timed out.
- **`relay_tool`:** `relay_info` lists everything again and names
  `provider` and `verbose`, when passed, in `ignored`; results are
  indented again.
- **Grok:** the Grok CLI cuts tool results at 20,000 bytes again (unless
  the worker's environment sets one of the two), the first relay
  tool call of a new chat can fail again, text around tool calls is glued
  again, and the usage card no longer says why it has no figure.
- **Inbox:** 0.9.31 does not read the browser's `oar_inbox_view`, and the
  `oar_inbox_filter` key it reads was removed by 0.9.32, so the Inbox opens
  on **All**. Unanswered, This relay, groups and folds are not there. Going
  up to 0.9.32 again brings back the view it had kept; a Mine / Agents
  choice made under 0.9.31 in the meantime is dropped.
- **🔥:** 0.9.31 ignores `copilot_conv_active_window` and uses its fixed 5
  minutes; whether 🔥 is on is kept. Going up again brings back the window
  you had set.
- **Claude:** a silent turn holds the chat again until you press Stop (and,
  when Claude Code ignores the Stop, until **☠️ Kill session**); 0.9.31 only
  writes such a silence to the worker log.
- **Paired relays:** a 0.9.32 Inbox lists a 0.9.31 relay's items without
  groups, and a 0.9.31 Inbox ignores the groups a 0.9.32 relay sends.

## [0.9.31] — 2026-11-17

Highlights: `/compact` keeps the chat on its own provider, model and
effort, and refuses with the reason, changing nothing, while that provider
is off or not set up. With Copilot switched off, nothing starts Copilot any
more: not a message sent just before the switch, not a worker replaced
after an update, not deleting a chat or reloading its history.

### Fixed

- **Compacting a chat keeps its provider.** The compacted chat stays on the
  chat's provider, model and effort; before, a chat on any provider but
  Claude moved to Copilot, also while Copilot was switched off, and lost its
  model. A Claude Cloud chat starts a new cloud session on the same
  repository and branch, and the summary names the branches the old session
  pushed.
- **Compacting is refused while the chat's provider is off or not set up.**
  `/compact` then says why and what to do, nothing is created or archived,
  and the command stays in the composer.
  This includes Claude chats, which compacted before while Claude was
  switched off, and Claude API chats at the monthly cap.
- **No Copilot worker starts while Copilot is switched off.** A message
  sent just before the switch went off no longer starts one, and a Copilot
  worker the relay replaces after an update is stopped and not started
  again.
- **Deleting a Copilot chat while Copilot is switched off no longer starts
  Copilot.** The chat is deleted and its session stays in the Copilot CLI's
  folder; reloading such a chat's history from Copilot is refused with the
  reason.
- **If a database update for the Copilot switch fails at startup, Copilot now
  stays off until the next restart retries it**, instead of being decided
  silently, and a switch that cannot be saved no longer stops the relay's
  start or breaks the pages that read it.
- **`/compact` no longer leaves "/compact" behind as the old chat's draft**
  when the new chat opens before the compact's own answer arrives.

### Upgrade notes

- No migration and no setting changes: 0.9.31 runs on a 0.9.30 database as
  it is, and the Copilot switch keeps its value.
- No dependency changes: `npm ci` after a pull in a git checkout installs
  nothing new.

### Downgrade notes

Going back to 0.9.30 is safe: `oar update --to 0.9.30` or `npm install -g
@oar-sh/oar@0.9.30` (in a git checkout: `git checkout v0.9.30`, `npm ci`,
then a relay restart). 0.9.31 adds no migration and writes nothing 0.9.30
does not read; compacted chats stay on the provider they were created on.
One case differs: when the Copilot switch is still unset because its
database update (migration 0043) failed under 0.9.31, 0.9.30 runs that
update again at its start and, when it works, keeps Copilot on for a relay
in use, as 0.9.31's next start would. When it fails again, 0.9.30 does not
keep Copilot off: the first read decides the switch from the Copilot CLI
(on when it is installed and has run once, off otherwise) and stores that
answer; if that answer cannot be stored either, 0.9.30 stops right after
it starts, because its first read of the switch throws. Going up to 0.9.31 again, the switch keeps the value it had.

## [0.9.30] — 2026-11-17

Highlights: GitHub Copilot is optional. Settings → Providers → Copilot has
an **Enable GitHub Copilot** switch like the other providers', a relay in
use keeps Copilot on, and a new relay starts with it on only when the
Copilot CLI is installed and has run once. Switching a provider off, or
removing its key, no longer moves a chat to another provider. A chat's
**︙** menu shows its worker's log, scrubbed of credentials, and an agent
can read its own. Archiving no longer starts an archived chat again, and a
reply you stopped is no longer run again after its session dies.

### Added

- **A switch for GitHub Copilot** (Settings → Providers → Copilot → Enable
  GitHub Copilot), like the other providers'. Off, Copilot leaves New Chat,
  the model lists, Select Models, Check Usage and the provider lists of
  paired relays on 0.9.30 (one still on 0.9.29 lists Copilot as set up, but
  a session it starts there is refused and nothing is created). A Copilot
  chat keeps its history but takes no message until it is switched on
  again: a send from the composer or an agent is refused, and a message
  queued another way (a schedule, a relay event, a plan card, a resumed
  turn) fails with a Copilot settings button. No Copilot worker starts
  while it is off, at start, on an unarchive or on a manual launch
  (`COPILOT_SWITCHED_OFF`), and the relay imports no Copilot sessions and
  reads no Copilot models or usage. Existing relays keep Copilot on; a new
  one starts with it on only when the Copilot CLI is installed and has run
  once (its version folder unpacked; `COPILOT_SDK_PATH` does not count),
  and otherwise you switch it on in Settings. New Chat lists the providers
  that are on and preselects the one you last started a chat on, and the
  OpenAI tab says when it needs the Copilot CLI, with Install.
- **📜 Worker log in the chat menu.** Any chat with a worker shows what its
  worker process wrote to its log: the last 2,000 lines, new lines live
  while it is open, and Load earlier back to 5 MB, in a view like a task's
  console. The header names the session, the file's path on the host, its
  size and last write, and the file a relaunch rolled it over to.
  Credentials are scrubbed on the relay first, there is no download, and
  only you and the conversation's own agent can read it; the agent reads
  its own with relay_tool's `read_worker_log`.
- **Task and log output scrub more credential shapes:** OAR's own tokens
  and file capabilities, Cookie and Set-Cookie headers, xAI keys, JWTs,
  `refresh_token` and `id_token`, an OAuth `code=` in a query string or form
  body, and `access_token` in JSON or `key: value` form.

### Changed

- **A message that reaches an archived chat without your composer brings
  the chat back to the list and runs:** an agent's message, a usage-limit
  follow-up or a plan card's action. In the web page the composer still
  asks you to unarchive the chat first.
- **An empty chat keeps its provider when that provider is switched off or
  loses its key.** Until now a chat that had not sent a message yet moved to
  Copilot when Claude, Claude API or Grok was switched off, or the OpenAI,
  Cursor or DeepSeek key was removed, and switching Grok on moved empty
  Copilot chats to Grok. Now nothing moves: the chat's first message behaves
  as in a started chat of that provider.

### Fixed

- **A reply you had stopped is no longer run again when its session dies
  or goes silent.**
- **A failed turn's question card no longer stays open in the Inbox, and
  answering it no longer fails silently.**
- **Archiving a chat whose session had died in the middle of a reply now
  ends that reply as failed, instead of starting the session again in the
  archived chat.**
- Archiving a chat now closes all its open question cards, also those of a
  queued message that no attempt asked yet.
- A plan card whose follow-up could not be queued now stays open so it can
  be pressed again, and a Stop sent to a reply the relay failed after a
  stall no longer stays pending.
- A chat unarchived in another tab now comes back to the chat list at once,
  without a reload.
- On Windows, `oar restart --now`, and a restart of a relay that does not
  answer, now stop all of the relay's processes (supervisor, runtime and
  session workers) before it starts again, and `oar stop` ends them all once
  the relay is down (at once with `--now`). A plain `oar restart` of a relay
  that answers still restarts only its runtime.
- An agent's relay tool call on its own relay that this relay refuses for want
  of an agent token now answers with this relay's own error and points to its
  server log, instead of advising to re-add the relay from its pairing link.
- Task and log output, worker logs and worker output now hide a credential
  even when a terminal code splits it (a colour code, another control
  sequence or an OSC); the relay's console log, which already dropped colour
  codes, now handles the other codes too.
- The chat title's tooltip and the toast after copying its session ID now
  name the chat's own provider instead of always "Copilot".

### Upgrade notes

- **Migration 0043** runs at the first start and writes
  `copilot_enabled = 'true'` on a relay that is in use (one with a
  conversation, or a setting a bare start does not write), so Copilot stays
  on and nothing changes. A fresh install decides once at its first start:
  Copilot on when the Copilot CLI is installed and has run once, off
  otherwise; installing the CLI later does not switch it on, so switch it on
  in Settings → Providers → Copilot. The migration changes no schema and
  never overwrites a value already there.
- **Empty chats stay where they are.** A chat with no message yet keeps its
  provider when that provider is switched off or its key removed; its first
  message then behaves as in a started chat of that provider. Start a new chat
  on a provider that is on instead.
- No dependency changes: `npm ci` after a pull in a git checkout installs
  nothing new.

### Downgrade notes

Going back to 0.9.29 is safe: `oar update --to 0.9.29` or `npm install -g
@oar-sh/oar@0.9.29` (in a git checkout: `git checkout v0.9.29`, `npm ci`,
then a relay restart). 0.9.29 starts and runs on the database as it is: it
never reads `copilot_enabled`, so Copilot is on there whatever the switch
said, as it always was in 0.9.29, and Copilot chats take messages again.
0.9.29 moves chats that have not sent a message yet when a provider's
settings are saved, never at start: every save on the Grok tab moves empty
Copilot chats to Grok while Grok is on, and empty Grok chats to Copilot
while it is off; switching Claude or Claude API off, and removing the
OpenAI, Cursor, DeepSeek or Claude API key move that provider's empty
chats to Copilot. So an empty chat left on Grok while it was off under
0.9.30 moves at the next save on the Grok tab, not only at a new
switch-off; on the other providers it moves only at a new switch-off or a
key removal. Going up to 0.9.30 again, the switch keeps the value
it had.

## [0.9.29] — 2026-11-16

Highlights: archiving a conversation cancels what was still queued for
it, so a scheduled prompt, an event or a follow-up no longer starts the
archived chat again. OAR sends push notifications with its own Web Push
sender instead of the `web-push` package, 13 fewer packages in an
install; the keys and the devices you already set up keep working.
Cancelling a queued or steered message closes the question cards its
turns asked.

### Changed

- **Archiving a conversation cancels its queued messages.** A scheduled
  prompt, an event or a follow-up queued before the archive no longer
  starts the archived chat again a few seconds later; a follow-up held at
  the usage limit goes with them, and one note in the chat says what was
  cancelled. A running turn still refuses the archive.
- **Push notifications without the `web-push` package.** The relay
  encrypts and signs Web Push itself (`node:crypto` and `fetch`), and a
  push service's redirect is treated as a failed send, not followed. The
  key pair stays the one in the relay database, so devices that get
  notifications today keep getting them, and nothing needs setting up.
- **Server routes split into smaller modules.** No change in behaviour.

### Removed

- **The `web-push` dependency,** and with it 13 packages from an install.

### Fixed

- **Cancelling a queued or steered message closes the question cards its
  turns asked.** A card that an earlier attempt of the message left open
  is shown as cancelled at once on every device, not left waiting for an
  answer until a reload.

### Upgrade notes

- **No migration** runs, and there is nothing to do. `web-push` leaves
  the dependencies; the VAPID keys and the push subscriptions stay in the
  relay database and are used as before. In a git checkout, `npm ci`
  after the pull removes the package (the relay no longer loads it, so
  nothing breaks before that).
- **Archived conversations:** from this version an archive takes the
  chat's queued messages with it. Unarchiving does not bring them back;
  send them again.

### Downgrade notes

Going back to 0.9.28 is safe: `oar update --to 0.9.28` or `npm install -g
@oar-sh/oar@0.9.28` (in a git checkout: `git checkout v0.9.28`, `npm ci`,
then a relay restart). The schema and the keys are the same, and 0.9.28
brings the `web-push` package back with it; push notifications keep
reaching the same devices.

## [0.9.28] — 2026-11-15

Highlights: Copilot runs on the SDK worker only, and **Settings →
Providers → Copilot** installs and updates the Copilot CLI for it. The
Copilot extension engine is gone, and with it `oar copilot`, the relay
that Copilot started, the Copilot terminal view with **🖥️ Inspect tmux
console**, the hand-started `server/relay.mjs` and the session restart
orchestrator; the **Settings → Features** tab is gone too, and what its
switches turned on is always on. The loop guard's limit is a setting
(30 prompts by default, 10 to 500, or never ask), its card can stop asking
for one session until you revoke that, reports to the session that started
a session are free, and a held schedule firing asks you in the Inbox. A
reply to a prompt an agent stopped waiting for still reaches it, as a late
reply. Every Check Usage tab draws a daily chart and a split by model, over
the last 7, 30 or 90 days.

### Added

- **Install and update the Copilot CLI from Settings → Providers →
  Copilot.** Linux and macOS use GitHub's install script, into
  `~/.local/bin`; Windows uses `npm install -g @github/copilot`; Update
  runs `copilot update`. Nothing is installed unless the download's
  checksum was checked. The relay runs the CLI once afterwards so its
  SDK is there, and Copilot chats use it without a relay restart. You
  still log in once in a terminal on the relay host (`copilot`).
  `oar doctor` and the panel give `copilot --version` 30 seconds, since
  its first run after an install unpacks the CLI.
- **Usage charts on every Check Usage tab.** Claude, Claude Cloud, the
  Claude API, Copilot, Cursor, Grok and OpenAI images get the two charts
  the DeepSeek tab has: a daily chart stacked by model and a split by
  model, one line cut into every model with each model's amount and share
  listed under it, largest first, from the per-day token booking. Both
  show every model, each in the same one of eight colours, and the daily
  chart names its peak day, its total and each model's total, with taller
  columns on a phone. DeepSeek's daily chart does the same. The Claude
  API, Grok and OpenAI images chart the money; Claude and Claude Cloud
  chart Claude Code's figure at API prices, labelled as not charged;
  Copilot and Cursor, which report no cost per turn, chart tokens. The
  Copilot tab gets a second pair for your own OpenAI key.
- **A 7 / 30 / 90 days picker above the charts,** one choice for every
  tab, remembered in the browser (30 at first). DeepSeek's daily chart
  takes it too; its "Where the money goes" stays all time and says so. A
  window with nothing to chart says "Nothing to chart in the last 7
  days."; a tab with nothing in 90 days has no charts.
- **"Allow for this session" on the loop guard's card.** Besides Allow
  and Deny, the card that asks whether an agent may keep prompting other
  agents now offers to stop asking in that session. It holds until you
  revoke it under Settings → Relays → Agent sessions (**Loop guard off
  for: … · Revoke**), survives relay restarts, follows a compaction, and
  ends when the session is archived or deleted.
- **A held schedule firing asks in the Inbox.** A schedule that fires
  into another session and is held by the loop guard puts one card into
  the conversation that set it (**Allow once**, **Allow for this
  session**, **Leave held**). It does not block that conversation's agent.
  It is withdrawn when a firing of that conversation goes again; after an
  unschedule it stays until you answer or dismiss it.
- **A reply to a prompt nobody waits for any more is delivered.** When an
  agent prompts another session with `wait_seconds` 0, or its wait runs
  out, the reply now comes into its conversation by itself as a late reply
  (a relay event): from a session on this relay as soon as its turn ends,
  from a paired relay within 15 seconds at first. An ack-only reply
  (`[ack] …`, "Received.") wakes nobody and rides along with the next
  event message. A session on this relay whose reply reached nobody,
  because the sender was archived or deleted, is told once.

### Changed

- **A prompt the agent did not wait for brings a late reply instead of a
  turn_end.** A watcher subscribed to the session it prompted no longer
  gets that turn's `turn_end` preview: the late reply carries the whole
  reply.
- **Session worker routing, continuation answer routing and generated-image
  continuity are always on.** They were on by default and could be turned
  off in Settings → Features; that tab is gone, with the reserved Worker
  fallback restart switch, which had no effect.
- **Copilot runs on the SDK worker only.** Copilot, OpenAI (BYOK) and
  OpenAI Image conversations each run in a headless worker on the SDK
  that comes with the Copilot CLI. The relay looks the SDK up each time
  such a worker starts, so a Copilot CLI installed or updated while the
  relay runs is used without a relay restart.
- **About shows the OpenAI row like every other provider:** online or
  idle from its own workers.
- **`oar doctor` checks the `copilot` command** instead of `gh`.
- **The `oar` menu has eight entries and Quit.** A digit beyond them is
  no longer taken as Quit, and the numbered prompt says `1-8`.
- **`oar --migrate-from <dir>` without a command** answers
  "--migrate-from needs a command." (it belongs to `oar setup`); it used
  to start `oar copilot`.
- **The preview lane's "not found" page and one autostart error say
  OAR.** They still named the project by its old name.
- **A Cursor worker on an older build is replaced as soon as its turn
  ends.** After an update, a Cursor worker that still ran the earlier code
  was replaced only after ten minutes without a delivery or a turn end.
  Cursor workers now state their kind, so they take the recycle path of
  the Claude, Claude API and DeepSeek workers: replaced once the session
  is idle, without waiting for the CLI, and handed nothing meanwhile.
  Background shells and tasks, which the Cursor SDK does not report, end
  with the old worker. This applies from the update after this one: a
  Cursor worker of an earlier version states no kind and still gets the
  ten minutes. So does one in a git checkout that runs the Cursor SDK
  from its own `node_modules`.
- **Deleting a Copilot, OpenAI (BYOK) or OpenAI Image conversation tries
  its Copilot CLI session once.** The relay deletes the CLI's session
  through the SDK while it deletes the conversation (one deleted before
  its first turn has none yet). When that fails, the conversation is
  deleted all the same, the relay log says *[delete] Copilot session …
  was not deleted: …*, and the session's state stays under
  `~/.copilot/session-state/`. Earlier versions queued such a session for
  the Copilot CLI extension to retry; nothing retries it now.
- **The loop guard's limit is a setting.** Settings → Relays → Agent
  sessions → **Loop guard** sets after how many prompts to other agents,
  without a message from you, the next one asks you: 30 by default, 10
  to 500 in steps of 10, or 0 to never ask. It applies to prompts to
  paired relays and to this relay, whether or not agent sessions are on.
- **Reports to the session that started a session are free.** A
  session's `send` to the session whose agent created it is not counted
  by the loop guard while its turn holds at least one of that session's
  prompts and nothing but those prompts and your own messages; a turn
  with a relay event, a scheduled prompt or a continuation in it still
  counts, and so do the starting session's own prompts.
- **The session worker socket still accepts `?token=`.** The 0.9.27 notes
  said this would be removed in the next version; it stays in 0.9.28 and
  goes in a later release.

### Removed

- **The Copilot Extension engine** and the engine choice in Settings →
  Providers → Copilot. `POST /api/settings/copilot` is gone; `GET` stays
  and answers the one engine, `sdk`, for paired relays on an earlier
  version.
- **The fallback to the extension when the Copilot SDK is not found.**
  Such a relay has no Copilot: a Copilot, OpenAI (BYOK) or OpenAI Image
  conversation fails with a message that names the missing SDK.
- **`oar copilot`** (with `--install-extension` and
  `--no-install-extension`), the menu's **Copilot session** entry and
  **`npm run copilot:relay`**, the Copilot terminal session with the
  relay attached. `oar copilot` and a bare `oar -- <args>` now end with a
  line that says the command was removed and points at `oar start`.
  `bin/bat/oar.bat`, the Windows command shim of a git checkout, is gone
  too.
- **The relay started by Copilot.** The extension started a relay as soon
  as the Copilot CLI loaded it (through the global wrapper, or inside the
  repository). The relay is started with `oar start` or the service.
- **Attaching an own Copilot CLI session** to an OAR conversation.
- **The terminal (TUI) view of a Copilot session and "🖥️ Inspect tmux
  console"** in the conversation menu, and with it xterm.js, which only
  that view loaded. Nothing takes the entry's place in this version; a
  view of the session worker's log is planned there for a later one.
  Until then a session's output is in its `worker-<session>.log` in the
  relay's `logs` folder. Session workers still run under tmux where it is
  installed.
- **Built-in Copilot CLI slash commands.** The SDK worker has none.
- **`node server/relay.mjs`, the standalone mode.** The Copilot relay
  started by hand beside a running relay, which polled `GET /api/pending`
  for work, is gone. Nothing started it, and beside a relay that launches
  its own workers it could take a message away from its conversation's
  worker.
- **The session restart orchestrator and the bridge owner.** The relay no
  longer restarts a session's Copilot CLI and waits for it to bind again;
  only the removed extension used that. `/api/status` has no
  `restartOrchestrator` field. The relay's own restart (**🌄 Restart web
  relay**, `POST /api/relay/shutdown` with `restart: true`, `oar
  restart`) is unchanged, and a relay started with `server.js
  --supervised` still works.
- **The routes only the extension and `server/relay.mjs` called:**
  `POST /api/session-sync`, `POST /api/session-workspace-root`,
  `GET /api/sdk-session-delete/pending`,
  `POST /api/sdk-session-delete/result`, `GET /api/restart-orchestrator`,
  `POST /api/restart-orchestrator/request`, `/rebind` and `/bridge-exit`,
  `POST /api/relay/recover-processing` and `POST /api/relay-session-link`.
  `GET /api/pending` stays for a process that plays a session's worker
  over HTTP: it needs the session in `x-relay-session-id` (`400` without
  it) and hands out only that session's messages. The workers take their
  turns over the worker socket.
- **The polling address at start.** The console banner no longer prints
  *CLI polling URL (for monitoring mode)*, and `readyBanner` in
  `/api/status` has no `pollingUrl`.

### Fixed

- **DeepSeek's "Where the money goes" bars compare.** Each model's bar
  was drawn full width, whatever it cost; it is now as long as its spend
  against the model that cost most, still split into its parts.
- **A wait abandoned at the moment the reply arrived no longer marks it as
  received.** The reply then reached nobody, and that turn's `turn_end`
  was held back too. It now comes as a late reply.
- **A message of a conversation that was never bound to a session runs in
  that conversation.** Such a message has no session of its own: a
  schedule or event subscription firing into it, a board follow-up,
  or a message carried into a compacted chat. A Copilot or OpenAI one
  could be picked up by the worker of another conversation, even a Claude
  one, and run there. Any other provider's waited without a worker and
  never ran. It now belongs to its conversation's own session: that
  worker is started for it, with the conversation's provider and working
  folder, and no other worker takes it.
- **A message whose conversation is gone no longer stays pending.** If the
  relay stopped in the middle of deleting a conversation, the
  conversation's waiting messages counted as pending and kept the host
  from suspending, for good. They now fail shortly after the delete, and
  at once when the relay starts.
- **Old waiting messages do not suddenly run.** When the relay starts,
  messages that waited longer than 24 hours for a worker the relay never
  started fail with a note in their conversation (“not run; resend it if
  it is still wanted”). Younger ones run.
- **macOS finds the Copilot SDK.** The relay looked for the Copilot
  CLI's version folders in `~/Library/Application Support/copilot/pkg`;
  the CLI writes them to `~/Library/Caches/copilot/pkg`. That folder is
  now searched first, the old one after it.
- **A message handed back during a session restart runs again.** A
  worker that handed a message back while the session restart
  orchestrator was draining, restarting or awaiting a rebind parked it,
  and with session worker routing on (the default) nothing released a
  parked row: the chat showed a queued turn that never ran. The
  orchestrator is gone (see Removed), and a message handed back goes back
  to pending with the usual retry delay.
  Messages parked earlier stay parked: the relay logs their number when
  it starts, and they can be cancelled in the conversation.
- **A choice button on a question notification answers the question.**
  The button sent the answer without the question's session, so the
  relay refused it ("session mismatch") for every question an agent
  session asked, and the tap only opened the conversation. The push now
  carries the question's session and the button sends it along, as the
  card in the app does, so other questions are answered with one tap.
  Approval, Safety-check and tool-permission cards (relay approvals,
  Claude Cloud permissions, Copilot's ask-mode tool permissions) get no
  answer buttons: tapping their notification opens the conversation. A
  phone whose service worker has not updated yet keeps opening the
  conversation until it does.
- **A failed worker launch no longer takes a running turn away.** When
  the relay launched a session's worker and the launch failed while
  that session's worker had just reported in (after a relay restart, or
  a worker the relay had lost track of), the failure overwrote the
  worker's entry and dropped its process id. Within half a minute the
  relay could take the worker for dead and take its running turn back.
  The worker now keeps its entry; the failed launch is only logged, with
  no restart and no count toward the restart limit. A deferred launch
  and one that reports no process id leave such a worker alone too.
- **A loop guard card pushes even while an OAR tab is open.** A tab on
  any session counted as having seen it, so neither this relay nor a
  paired one pushed it, and agents waited on the card unnoticed.

### Upgrade notes

- **Anything that started `server/relay.mjs` or the Copilot relay.** A
  script, systemd unit, tmux line or Windows scheduled task that ran
  `node server/relay.mjs`, `npm run copilot:relay`, `oar copilot` or the
  Copilot CLI to bring the relay up now fails or starts nothing: remove it.
  Start the relay with `oar start`, or at boot with `oar service install`
  (in a git checkout `npm start` or `node server/server.js`); it starts
  every session's worker itself. A unit or task that already runs
  `oar start`, `oar service` or `server/server.js` (`--supervised` too)
  needs no change. A script that called the removed restart routes
  (`/api/restart-orchestrator…`, `POST /api/relay/recover-processing`)
  restarts the relay with
  `oar restart` or `POST /api/relay/shutdown` with `restart: true`
  instead.
- **The loop guard asks after 30 prompts, as before.** The number is now
  **Settings → Relays → Agent sessions → Loop guard** (10 to 500 in steps
  of 10, or 0 to never ask), stored as `remote_relay_agent_prompts_before_asking`
  in `app_settings`.
- **Migration 0042 adds three columns to `relay_event_own_prompts`.**
  Prompts sent in the hour before the update can still get a late reply;
  older ones keep their `turn_end` as before.
- **The feature switches are ignored.** The four `COPILOT_REMOTE_*`
  variables (`COPILOT_REMOTE_SESSION_WORKER_ROUTING_ENABLED` and the
  continuation, fallback restart and image continuity ones), the
  `feature_*` settings rows and a `features` key in `config.json` no
  longer change anything. A relay that had one set to off runs with it on
  and says so once in its log at start. `GET/POST /api/settings/features`
  and the `features` field of `/api/status` are gone; a page loaded before
  the update shows *Failed to load feature flags from the relay.* in its
  Features tab until it reloads.
- **A relay set to the Extension engine runs on the SDK worker.** The
  stored choice is ignored and kept, and the relay says so once in its log
  at start: *the Copilot Extension engine is gone, Copilot runs on the SDK
  worker; ignoring copilot_engine=extension (app setting)*. A Copilot CLI
  session of the old engine that still runs after the update is handed no
  further turn, even while it still reports to the relay. It is stopped
  when its conversation gets its next turn, and an SDK worker takes over
  (the log names it: *worker launcher: session=… stopped pid=…, a process
  of this session that is no session worker (left by an earlier
  version)*). Until that turn it keeps running.
- **Copilot, OpenAI (BYOK) and OpenAI Image conversations need the
  Copilot CLI** installed on the relay host and run once (`copilot
  --version`). A relay that does not find the SDK has no Copilot, and
  those conversations fail with *Copilot SDK not found. Install the
  GitHub Copilot CLI and run it once (copilot
  --version); no relay restart is needed. Looked in: …*
- **The old global wrapper is removed.** Earlier versions' `oar copilot`
  wrote `~/.copilot/extensions/web-relay/extension.mjs`, which would now
  fail on every start of the Copilot CLI. The relay removes it at its
  first start, and `oar update` removes it too, when it is the generated
  one and the extension it loads is gone (*removed the Copilot CLI
  extension wrapper of an earlier version: …* in the log). A wrapper
  edited by hand stays. `oar uninstall` still removes it.
- **The relay is started with `oar start` or the service only**, no
  longer by starting the Copilot CLI.
- **The Copilot engine select is gone.** A page loaded before the update
  still shows it in Settings → Providers → Copilot, and changing it there
  shows *Failed to update Copilot settings* until the page reloads.
- **The restart orchestrator's config keys and `cliPort` are ignored**,
  without a warning: `restartGracefulTimeoutMs`, `restartReadyCooldownMs`,
  `restartShutdownTimeoutMs`, `restartSpawnTimeoutMs`,
  `restartRebindTimeoutMs`, `restartMaxAttempts`, `restartRetryBackoffMs`
  and `cliPort` in `config.json`. A `cliPort` no longer keeps the preview
  lane off its port.
- **Half-deleted conversations go.** A conversation an earlier version
  left hidden and half deleted, waiting for a clean-up only the extension
  reported, is removed at the first start, with its messages. This is
  not new: the relay has retried unfinished deletes at every start, and
  without that clean-up the delete goes through.
- **Leftovers in the database.** The `sdk_delete_requests` and
  `relay_restart_orchestrator` tables stay in an existing database and
  are no longer read; a new database no longer gets the second one.

### Downgrade notes

Going back to 0.9.27: `oar update --to 0.9.27` or `npm install -g
@oar-sh/oar@0.9.27` (in a git checkout: `git checkout v0.9.27`, then a
relay restart).

- **The switches come back as they were.** 0.9.27 reads its stored
  feature values again: nothing was deleted, so a switch you had set to
  off is off again there.
- **The Extension engine comes back.** 0.9.27 reads `copilot_engine`
  again, and its `oar copilot` writes the global wrapper again on its next
  run.
- **Late replies stop.** 0.9.27 ignores the three new columns; a late
  reply recorded but not delivered yet stays undelivered.
- **The loop guard is fixed at 30 again.** 0.9.27 ignores the stored
  limit and the **Loop guard off for** list (`remote_relay_loop_guard_off`),
  so a session you allowed asks again after 30 prompts; both stay in the
  database and count again after the next update.
- **The Copilot CLI stays installed.** 0.9.27 has no install button but
  uses a CLI that 0.9.28 installed: on Linux and Windows it finds its SDK
  as before. On macOS 0.9.27 looks only in
  `~/Library/Application Support/copilot/pkg`, not in
  `~/Library/Caches/copilot/pkg` where the CLI writes its versions, and
  falls back to the Extension engine.
- **Updating again after going back:** a prompt 0.9.27 sent and no wait
  received the reply to (it keeps them a day) gets its late reply then;
  one whose reply a wait received does not.

## [0.9.27] — 2026-11-13

Highlights: a new security model, in plain words. Agents no longer hold
the relay token: the relay keeps only its hash, and every session gets an
agent token of its own (`OAR_AGENT_TOKEN`) that opens what agents need and
none of your routes. Only you answer question cards, Safety checks and
plan cards, signed in to the relay they belong to. Browsers hold a session
of their own instead of the token, with a proof key that a page on another
port of the relay host never gets; **Settings → Security** lists them,
signs in another device with a single-use link or QR code, and tells every
browser when a new one signs in. Paired relays sign in with keys of their
own, and a remote prompt's origin is the relay that signed in, never what
the request claims. The relay token can be replaced from the web UI
without signing anyone out. Claude sessions ask you before an edit to a
sensitive file such as `.bashrc` or anything under `.git/`. **🔥** left of
the sidebar's filter shows only the sessions that are active. And after an
update, a session worker the relay could not stop is no longer taken for
replaced: the stop is retried, and its chat says so after three tries.

### Added

- **🔥 Active sessions only.** A toggle left of the sidebar's filter shows
  only the sessions working, active in the last 5 minutes, or with a card
  waiting for you, with their count; it combines with the title filter,
  follows along live and is remembered per browser.
- **Agent tokens.** Every session's environment gets `OAR_AGENT_TOKEN`, a
  token bound to that session's conversation. Workers, their CLIs and
  tools, and OAR's MCP server call the relay with it. It opens the routes
  agents need (reading, prompting, their own turns and cards, relay_tool,
  files, git, their own conversation's previews, moving a session into an
  existing group or out of one, a queued restart and its cancel) and none
  of yours. `oar agent-token` prints one for scripts on the relay host; it
  is never the relay token. Every API route says what an agent and a
  paired relay may do, and a route it does not list is yours. `oar status`
  and `oar doctor` say *owner token: set (hashed)*.
- **Browser sessions.** Signing in gives the browser a session of its own:
  the cookie holds a random `oars1_…` secret, the relay only its hash. A
  session lasts 30 days from its last use and 400 days at most; at most 50
  are kept. Sessions can be listed, renamed and signed out one by one, all
  others at once, or this browser (`/api/auth/sessions`, `DELETE
  /api/auth/session`). Signing one out closes its live connection and
  stops its device's notifications. A browser whose session no longer
  counts shows *This browser was signed out* on its sign-in page; a
  notification answered after that says *Signed out, open OAR*. A sign-out
  that reaches a page with Settings or a dialog open closes them, so the
  sign-in box is never hidden behind them.
- **Settings → Security.** A new Settings tab lists the browsers signed in
  (this one tagged; created, last seen, last address and how each signed
  in, *from the terminal (oar url --sign-in)* included) with Rename and
  Sign out, and signs out all other browsers or this one. **Sign in
  another device** makes a link `…/?signin=oarc1_…` that signs one more
  browser in, once, within 10 minutes, without the token changing hands,
  with a Copy button and a countdown. Its QR code shows after a tap on
  **Show QR code** and hides again after a minute, when you leave the page
  or Settings, when the link is used or expires, and on **Hide QR code**.
  A new link revokes the previous one of the same browser (`POST
  /api/auth/signin-codes`, which answers with the QR code as a module
  matrix).
- **Replace the relay token from the web UI.** **Generate new relay
  token** (`POST /api/auth/owner-token/rotate`) asks first, then shows the
  new token once, with Copy and Copy pairing link, and the paired relays
  that still need it with how to re-pair them. The old token stops working
  at once; signed-in browsers, agents and session workers carry on, and
  the rotation is logged with the session that did it. The dialog is a
  form your password manager can save from (**Save in password manager**,
  the relay's name as the user name), with **Show**. It says when the old
  token was last used by something other than a browser page, and from
  which address (never the token; also `GET /api/auth/owner-token`), gives
  each paired relay still on the old token **Open there** (its Settings →
  Relays → Add a relay; you paste the pairing link, nothing is carried in
  the address), and hints to clear the clipboard after pasting. Closing it
  removes the token from the page. The sign-in box is a password-manager
  form the same way.
- **Security notices.** A banner under the header recommends a new relay
  token once after this upgrade (dismissed once for the relay), says when
  the token was changed outside OAR, and says when the relay was started
  with its token on the command line (`GET /api/auth/notices`). While a
  new token is recommended (the upgrade or the changed-outside banner was
  dismissed and the token not replaced; `recommendations` in the same
  answer), the Security tab carries a quiet dot and the token row a
  *Recommended* tag, until the token is replaced.
- **`oar url --sign-in`** prints a link and QR code that sign one browser
  in, once, within 10 minutes, for the address a phone reaches. It works
  in a terminal only (`--yes` does not stand in for one), not with
  `OAR_AGENT_TOKEN` set, and the relay makes at most 3 such links in 10
  minutes (`POST /api/auth/signin-codes/terminal`, for the `oar` command's
  own token straight over loopback). A new link replaces the one before
  it, and the command says so. Such a browser is listed "via the
  terminal". Plain `oar url` prints no token.
- **New sign-in notices.** A browser that signs in with the relay token, a
  sign-in link or a terminal link is announced to every other browser
  before the sign-in completes: live on their open pages, as a push
  notification *New browser signed in* and in `GET /api/auth/notices`
  (`signins`), kept 7 days. The push is on by default (a switch in
  Settings → Notifications), comes also while a device is in use, goes to
  every device with a session other than the new one, whatever device id
  the new browser gives, and several within 5 minutes replace one another;
  it has a **Sign it out** action, and its tap opens Settings → Security.
  In the page the notices are one row of the banner, one line however many
  there are (*New browser signed in: <name>, <address>, via …*, or *3 new
  browsers signed in (latest: …)*): **Show all** opens the list over the
  conversation, each with how and when it signed in and **Sign it out**,
  and one **Got it** (`POST /api/auth/notices/dismiss-signins`) dismisses
  them all. A sign-in from the relay host with forwarding headers shows
  *this host*, with the forwarded address in brackets, in the notice and
  in the list of signed-in browsers. Over 20 notices, one whose browser is
  signed out or that a browser dismissed goes first; a terminal sign-in's
  notice stays while that browser is signed in. Each browser dismisses a
  notice for itself only, and a browser that signs in again sees the ones
  it had dismissed again; signing browsers out takes back neither a notice
  nor a push.
- **Paired relays sign in with their own key** (remote-relay protocol 2).
  Pairing uses the other relay's token from its link once: each relay
  sends the other a key (`oarp1_…`, checked back at the stored address
  before it is kept), and the token held for the other relay is dropped
  once its key worked. Relays paired before switch to keys by themselves
  within about a minute once both run this version. Keys renew every 30
  days; **Renew key** and **Revoke key** per relay. A revoked key stays
  void until you renew it or that relay is added again from its pairing
  link, which gives it a working key again; only removing the relay and
  replacing the relay token lock it out for good.
- **A remote prompt's origin is the relay that signed in, never what the
  request claims.** The session part is that relay's own statement. A key
  claiming another relay is refused (403 `REMOTE_RELAY_ORIGIN_MISMATCH`),
  and so is the relay token or a browser claiming a relay that has a key
  (403 `REMOTE_RELAY_PEER_KEY_REQUIRED`; an agent token's claim is
  ignored, not refused). Refusals are logged, counted per relay ("N
  refused claims since start" in Settings → Relays) and the first one per
  relay puts a notice in the Inbox. Contact unlocks, answering past the
  hop limit, creator send-back, the settings creator match, push
  suppression and push claims follow verified origins of a live entry at
  its key epoch only, from the first start (no grace period). Claims from
  older relays are shown as unverified: a "claimed" tag on the badge,
  "(unverified)" in the header line the agent reads, and they open none of
  these. The sender is told why and how to fix it (`originVerified: false`
  and a notice). A keyed relay's address and relay id are pinned: a change
  revokes its keys and holds new ones until you confirm it.
- **Re-pair**, one click per relay in Settings → Relays: keys both ways
  again; for an older relay, or one that no longer takes what this relay
  holds, it opens Add a relay with the address filled in, and the pasted
  pairing link updates the entry in place. Each row says Keyed, Legacy
  token, Old version, One way, Inbound only or Re-add from link (the other
  relay refuses this one for want of a key it takes: its key was revoked
  there, it no longer lists this relay, or none is held); an agent refused
  that way is told to ask for the same. A refused call says whether the
  key or the token was rejected (*Rejected the key it gave this relay
  (401)*).
- **A one-way pairing keeps a key, never the token.** Added with "Also add
  this relay there" off, the token from the other relay's link is used for
  the add alone, in memory: that relay gives this one a key of its own
  (the same scope as any paired relay's key) and lists it as **Inbound
  only** (it never calls it; **Remove** there revokes the key at once).
  This relay checks the key at that relay's address and stores only the
  key, so its prompts arrive there verified, that relay's Inbox, asks and
  watches work, and replacing that relay's token does not break it. If the
  exchange fails halfway nothing is stored and the form says so. Adding
  one way again replaces the key; adding the other way later turns the
  inbound-only row into a normal one, keys both ways, no second row. The
  row here says **One way**; Re-pair opens the pairing-link field (with
  "Also add this relay there" it becomes two-way). Minting such a key is
  yours: an agent token or a paired relay's key gets 403.
- **One way with a relay older than 0.9.27** still works as before: no key
  there, so this relay keeps its token and its prompts arrive as claimed.
  The add says so, and the row says **Old version**.
- **Answer a paired relay's question in a popup.** In the Inbox, a paired
  relay's pending ask, plain question card or approval gets option buttons
  (approvals: **Answer there**) when that relay is on this version
  (`capabilities.answerLink` in `GET /api/relay/identity`). A button opens
  that relay's page in a small window (`?answer=<id>&option=<n>`, no
  opener, no referrer) with the full card, the option picked and
  **Confirm**: the link answers nothing, Confirm opens only after the
  window was on screen and focused for 800 ms and you moved the pointer or
  pressed a key there, and it sends that relay's own option text. Signed
  out there, the sign-in box comes first (*Sign in to <relay> to answer*).
  The window closes itself, and the Inbox reloads when you are back. Plan
  cards, cards with fields and multi-select cards keep **Open there**.
- **Settings → Relays → This browser on your paired relays**: per paired
  relay, **Sign in there** and **Turn on push there** (its Notifications
  tab), in a new window; each relay keeps its own sign-in. A relay on this
  page's host with another port is flagged: the two share one sign-in
  cookie and sign each other out.
- **`?settings=<tab>`** opens Settings at that tab once the app has
  started (`&add-relay=1` with `relays`: the Add a relay form, empty).

### Changed

- **The relay token is stored as a hash.** `authToken` is gone from the
  config: at its first start the relay moves it, with the same value, into
  `relay-secrets.json` in its data folder as a SHA-256 hash, and out of
  `relay-previous.json` too. New tokens look like `oaro1_…`; tokens of
  earlier versions keep working. `oar copilot` no longer puts the token on
  the relay's command line. A `--token` is read on the first start only,
  when no token is stored yet; after that it is ignored with a warning,
  never in force, and the relay's supervisor passes it to no restart. An
  `authToken` put back into the config by hand becomes the relay token and
  is logged as a token changed outside OAR. `oar setup --new-token`
  records the new token's hash in the relay's database itself, so the next
  start raises no alarm; a database restored from a backup older than such
  a replacement shows the alarm once. A `relay-secrets.json` the relay
  cannot read (permissions, a program holding it open) stops the start
  with exit code 78 and a line naming the file; the relay never makes a
  new token over it.
- **Only you answer question cards.** No agent answers or dismisses any
  card, an ordinary one of another conversation included, and no paired
  relay either: 403 `AUTH_PERSON_REQUIRED`. relay_tool's `answer_question`
  says *Only the person can answer questions; ask them in the relay UI*.
  Plan cards and the Inbox are yours alone too. A paired relay's questions
  are answered on that relay; the Inbox no longer answers them over the
  pairing, and shows its asks read-only with **Open there**, which opens
  that relay's web UI on the session.
- **Claude sessions ask you before an edit to a sensitive file, instead of
  allowing it.** An edit to a file Claude Code marks as sensitive
  (`.bashrc` and other shell startup files, `.npmrc`, anything under
  `.git/` or `.claude/`, …) now gets a **Safety check** card in every
  mode, autopilot included, showing the file and the whole change, with
  **Allow once** and **Deny**. Only you can answer it: an agent token gets
  403 `AUTH_PERSON_REQUIRED`, a paired relay's key 403
  `REMOTE_RELAY_PEER_SCOPE`. It never allows more than that one edit, a
  card left unanswered denies the edit, and a change over 8000 characters
  is refused without a card (see [Security notes](docs/security.md)).
- **Agents may queue a restart, nothing more.** `POST /api/relay/shutdown`
  with an agent token takes only `{ "restart": true, "reason": "…" }` and
  is logged with the reason and the calling session; a restart now and a
  plain shutdown are yours (403 `AUTH_PERSON_REQUIRED`).
- **Agents are held as another relay's agent.** Their `owner_approved` is
  ignored (this relay's own relay_tool still states it after your Allow
  card), and their plan-only, mode and `mayCreateSessions` changes are
  held as for another relay's agent. They name existing session groups
  only: `update_session` with a new group name gets 403
  `AUTH_PERSON_REQUIRED`, and `create_session` with a group that is not
  there starts the session in no group, with a warning.
- **`oar` runs on an agent token.** `oar status`, restarts and `oar
  update` call the relay with the cli agent token. `oar url` prints the
  address without a token link: the relay keeps only the hash. `oar setup`
  shows a new token once, with its sign-in link and QR code. `oar setup
  --new-token` needs a terminal and the typed word NEW; signed-in browsers
  stay signed in, agents carry on. `oar stop`, `oar stop --now`, `oar
  restart --now` and `oar uninstall` work on a running relay without the
  systemd service: the relay takes a stop and a restart now from the `oar`
  command's own agent token over loopback, and logs it. Loopback means
  really local: with `X-Forwarded-For`, `Forwarded`, `X-Real-IP` or
  `X-Forwarded-Proto` the request is refused (403), as a same-host proxy
  connects from 127.0.0.1 too. On a terminal, `stop --now`, `restart
  --now` and `uninstall` ask y/N first; without one they need `--yes`.
  None of this is a boundary (docs/security.md).
- **No token printed without a terminal.** A relay's first start and `oar
  setup` run without a terminal make a token and store only its hash;
  nothing prints it, since that output lands in logs agents can read. `oar
  setup --new-token` needs a terminal for both its input and its output,
  never replaces the token without showing the new one, and works also
  when no browser is signed in any more.
- **Pairing never hands out this relay's token.** Pairing back carries no
  token: for relays running this version pairing goes both ways again, the
  keys are the way back, and an older relay is told to add this relay by
  hand. A pairing that used "this relay's own token" keeps that token as
  its own (only the start that moves the token out of the config gives
  those older pairings that token), and a pairing that gave this relay no
  token is stored as such and sends none.
- **A paired relay's key opens only the routes relays call each other
  on**; anything else answers 403 `REMOTE_RELAY_PEER_SCOPE` (which
  replaces `AUTH_PEER_SCOPE`), among them switching a session's billing,
  pairing, settings and answering any card or ask. A key's
  `owner_approved` is ignored (it changes the settings only of sessions
  that relay started here) and it never moves a session to another folder.
  Asks, session watches and the Inbox read from a paired relay need its
  key: a relay paired one way, or an older one, gets the reason instead.
  Replacing the relay token leaves keyed paired relays working; the
  rotation lists only the relays without a key.
- **New answers.** 403 `AUTH_PERSON_REQUIRED` (an agent token on a route
  that is yours), 403 `AUTH_CONVERSATION_MISMATCH` (a session's agent
  token on relay_tool for another conversation), 403
  `AUTH_RELAY_TOOL_REQUIRED` (an agent token starting a session past
  relay_tool), 403 `AUTH_CROSS_SITE` (a write from another site), 401 with
  the `OAR_AGENT_TOKEN` hint, 401 `AUTH_SIGNED_OUT` (a browser session
  that no longer counts), 403 `AUTH_SESSION_PROOF` (the session cookie
  without its proof key), 403 `AUTH_COOKIE_UPGRADE` (a cookie from before
  sessions; the page trades it), 409 `AUTH_UPGRADE_PENDING` (that trade
  again within 10 seconds), 403 `AUTH_FILE_CAPABILITY` (a wrong file
  capability), and for paired relays 403 `REMOTE_RELAY_ORIGIN_MISMATCH`,
  `REMOTE_RELAY_PEER_KEY_REQUIRED` and `REMOTE_RELAY_PEER_SCOPE`.

### Fixed

- **Dependency scanners list only OAR's own dependencies.** The agent SDK
  pins ship as `server/agent-sdks/<sdk>/pin.json` and `pin-lock.json`
  instead of `package.json` and `package-lock.json`, which scanners such
  as Socket read as OAR's own and so listed the Claude and Cursor SDKs,
  their peers and koffi as dependencies. The relay writes them as
  `package.json` and `package-lock.json` for `npm ci` as before, and the
  SDK folders keep their names: installed SDKs are not downloaded again.
- **The Safety check card shows more hidden characters.** Soft hyphens,
  the invisible operators (U+2060–U+2064), tag characters
  (U+E0000–U+E007F), variation selectors (U+FE00–U+FE0F, U+E0100–U+E01EF),
  the combining grapheme joiner, the Mongolian vowel separator, the Hangul
  fillers and the blank braille pattern in a tool name, command or reason
  now show as visible escapes, like bidi controls.
- **Formulas in replies: bare environments, punctuation, macros.** A
  `\begin{align*} … \end{align*}` (or any environment KaTeX sets as a
  display: equation, align, gather, cases, the matrices, array, CD and
  their variants) written at the start of a line without `$$` is now
  rendered; before, Markdown showed it raw and ate its `\\`. The full stop
  or comma straight behind an inline formula no longer wraps onto a line
  of its own. Macros a reply defines with `\def`, `\gdef` or `\newcommand`
  now hold for the later formulas of that reply, and never for another
  one.

- **A worker the relay could not stop no longer counts as replaced.** When
  the process list did not show a session's worker that was still running,
  the worker recycle after an update (and the Claude billing switch) took
  the stop as done while the old worker went on taking the session's
  messages; after an update that had removed its SDK, the next message
  failed on it. The stop now counts as failed and is retried, as for a
  worker that survives its stop. The relay tells a worker by its pid and
  the time its process started, so a process that only got an old worker's
  pid is neither blamed nor stopped as that worker. A new worker that got
  the stopped one's pid counts as new when both start times can be read;
  otherwise it is stopped again and relaunched, never doubled.
- **A worker the relay cannot stop is shown in its chat.** When the
  replacement of a session's worker after an update fails three times in a
  row (an old worker that does not stop, a launch that fails), the chat gets
  a note saying so, with the old worker's pid (when the relay could check
  that the process still is that worker) and how to stop it by hand;
  before, only the relay's log said it. The troubleshooting guide has the
  way out under "A chat's old worker does not stop".
- **A failed SDK reinstall says so, in the CLI and in Settings.** When npm
  fails, `oar sdk install <sdk> --reinstall` now says the reinstall failed,
  names the installed folder that stays in use and exits with 1; before, it
  said the SDK was ready and exited with 0. The Reinstall button in Settings
  now shows "Reinstall failed: <reason>. <folder> stays in use." under the
  row, which stays Installed, and opens the install log; before, the row
  went back to Installed with a "Finished" log and no word of the failure.
  The note is kept in memory only: a relay restart clears it, and the row
  shows Installed again.

### Security

- **The session cookie needs its proof key.** Cookies are not isolated by
  port, so a dev server an agent runs on another port of the relay host
  receives the session cookie whenever you open it, from a phone on your
  LAN too, and could replay it. Signing in now also gives the page a proof
  key (`oark1_…`), once, in the JSON answer; the relay keeps only its
  hash. The page sends it as `X-OAR-Session-Proof` with every API request
  and in the Socket.IO handshake; the cookie without it gets 403
  `AUTH_SESSION_PROOF`, reads included. Only the content a browser loads
  by itself (attachments, generated pictures, media) still opens on the
  cookie alone; agent tokens read all of it anyway. A session without a
  proof hash never opens anything, those included. A browser that lost its
  key (site data cleared) is signed out and signs in again.
- **The proof key goes to this relay's own API only.** The page sends
  `X-OAR-Session-Proof` only to its own origin's `/api/` paths, the
  service worker to its scope's `api/`; any other address (a picture an
  agent put in a reply, on another port of the relay host) never gets it.
  Such a picture has no 🖍️ in the viewer, and an API path that would leave
  the origin (`//host/…`) is refused before it is sent.
- **Browsers from before sessions** trade their old cookie for a session
  and a key when the page starts, or when a call gets 403
  `AUTH_COOKIE_UPGRADE`, without showing the sign-in page. The trade must
  come from the relay's own page, its answer clears the old cookie and
  sets the session's, and one old cookie makes one session per browser:
  tabs take turns, and the relay answers a second trade within 10 seconds
  with 409 `AUTH_UPGRADE_PENDING`.
- **The browser cookie no longer holds the relay token.** A request with
  the token as Bearer makes no session, so scripts and paired relays never
  add browsers to the list; sessions are made at the sign-in route only.
- **Files by path need the proof key or a file capability.** The session
  cookie alone no longer reads `GET /api/drives/file` or `/api/files/…`.
  The page loads pictures, videos, downloads and PDFs by path with a `k`
  in the address: a capability it asks for with its proof key, bound to
  its browser session and the one file, valid for at most 10 minutes and
  renewed as needed. A wrong one gets the same 403 `AUTH_FILE_CAPABILITY`
  whatever the path: the relay checks a `k` before it resolves a link,
  looks at the disk or lists the drives (its form, expiry and session even
  before the route runs), so a wrong one tells nothing about the files.
- **Files no route serves.** Whatever the credential, the relay never
  serves its secrets file, its database files or its config; this also
  covers a backup being written (`*.db.partial`), the secrets file's
  temporary copy during a write, and database files in the folders an
  upgrade takes an earlier database from. A backup folder moved in the
  settings counts at once, and a folder whose name starts with `..` is no
  longer taken for one outside.
- **Media addresses carry a tag.** `GET /api/media/:id/content` answers
  404 to an id without its tag `t`, whoever asks, before it looks anything
  up, so a replayed cookie cannot walk the ids. The gallery gets every
  address with its tag; old addresses stop working when the agentKey
  changes. The gallery serves a file a message names by its path only as a
  picture or a video; other files by path (texts, PDFs) are no longer
  listed under Files or served there, and open from the chat with a file
  capability instead.
- **Credentials are cut out of the log.** Every prefixed relay credential
  (`oaro1_`, `oara1_`, `oars1_`, `oarc1_` and `oarp1_`), file capabilities
  (`fc1.…`, the `k` of a file address) and media tags (the `t` of a media
  address) are cut out of the relay's log, and the preview proxy never
  forwards a prefixed credential.
- **Writes from another site** with the browser cookie, a page on another
  port of the relay host or a sibling host of the same domain included,
  get 403 `AUTH_CROSS_SITE`. The cookie stays host-only (no `Domain`
  attribute) and is `Secure` over HTTPS, a trusted TLS proxy included.
- **An agent token acts for its own session.** relay_tool refuses a call
  that names another conversation (403 `AUTH_CONVERSATION_MISMATCH`), an
  agent token's `X-OAR-Remote-Origin` header and body `origin` are
  ignored, and it starts sessions only through relay_tool
  `create_session`, where may-start-sessions, the cap and your Allow apply
  (403 `AUTH_RELAY_TOOL_REQUIRED` on the bootstrap and on a send that
  opens a conversation).
- **Agent tokens never open the Socket.IO channel.** The worker socket
  takes an agent token only for its own session and only in the
  `Authorization` header, never the browser cookie. A worker started
  before the upgrade keeps working on the owner token in its URL
  (`?token=`) until the relay recycles it or the token is replaced, which
  closes its socket. That `?token=` is a transition and is removed in the
  next version: it takes the owner token only, every use is logged as a
  warning by the credential's shape (never its value), and the value is
  cut out of the URL before anything logs it.
- **Signing out ends what the browser had.** Signing in again over a
  session, and a session that expires or is pushed out by the 50-browser
  limit, sign the old one out like "Sign out": its live connection closes
  and its device's push notifications stop; an upgraded browser's page
  sends its device id once, so this works for it too. "Sign out this
  browser" empties the outbox, in the page and in the service worker, and
  stops a replay under way: sends queued while signed in are not sent
  after the next sign-in. "Sign it out" on a new sign-in does the same
  when that browser is this one; signing out another browser leaves this
  one's outbox alone. A send refused for the sign-in (401, 403
  `AUTH_SESSION_PROOF` or `AUTH_COOKIE_UPGRADE`) stays queued for after
  it, at most 10 attempts, and a refused live connection no longer drops a
  key another tab has just stored.
- **Cookies and the lockout.** A cookie header with a malformed `%` no
  longer fails the request with a 500, and of several `copilot_auth`
  cookies (another relay on the same host) the first valid one counts; a
  stale one never clears it. Only the first two are read, and each of
  those that matches nothing counts toward the lockout, so many values in
  one Cookie header are no way around it.
- **Framing.** The app's page, a shared link's reader and "Preview as
  shared" carry `Content-Security-Policy: frame-ancestors 'self'` besides
  `X-Frame-Options: SAMEORIGIN`.
- **What stays open.** [Security notes](docs/security.md) say what agent
  tokens do not close. A stolen session (the cookie and the key of a
  browser on the relay host) is a full person session. To recover:
  generate a new relay token, sign in with it, then "Sign out all other
  browsers".

### Upgrade notes

- **Database migration 0041** runs at the first start: it adds the browser
  sessions table, with each session's proof-key hash in its `proof_hash`
  column. As before, the relay first copies its database to the backups
  folder. A database that already has the table without that column (a
  pre-release build) gains the column and keeps its rows; those browsers
  sign in again.
- **The relay token is hashed.** At its first start the relay moves the
  token from `config.json` (and `relay-previous.json`) into
  `relay-secrets.json` in its data folder, as a SHA-256 hash, and takes
  `authToken` out of the config. The same token keeps working; keep it in
  your password manager, since no file holds it any more.
- **Scripts: `OAR_AGENT_TOKEN`.** Scripts that read `authToken` from the
  relay config must switch: use the `OAR_AGENT_TOKEN` environment variable
  a session has (group moves and queued restarts keep working; routes that
  are yours refuse it), and outside a session the token `oar agent-token`
  prints. A script that sends no token gets 401 *The relay token is no
  longer in the config; use OAR_AGENT_TOKEN*. Your own scripts that call
  the API with a browser's cookie need its `X-OAR-Session-Proof` too;
  better, give them `OAR_AGENT_TOKEN`.
- **Browsers move to sessions once.** A browser signed in before this
  version stays signed in: when the page starts, it trades the token in
  its cookie for a session and its proof key. A tab left open from before
  the update runs the old page and needs one reload.
- **Paired relays: protocol 2.** Relays paired before switch to keys both
  ways by themselves within about a minute once both run this version;
  **Re-pair** does it at once. A paired relay older than 0.9.27 keeps
  working on this relay's token, unverified: its prompts arrive "claimed",
  and its asks and session watches are refused until it is updated and
  re-paired. Stored prompts from before this version read as unverified. A
  one-way pairing added from now on gets an inbound-only key from the
  other relay instead of keeping its token. A relay that still calls with
  this relay's token needs the new pairing link after a token change
  (Settings → Relays → Add a relay updates the entry in place).
- **Replace the token once.** The web UI recommends a new relay token once
  after the upgrade, in a banner (dismissed once for the relay) and, once
  that is dismissed, with the *Recommended* dot in Settings → Security
  until the token is replaced: agents could read the old one, and earlier
  copies may sit in shell history or backups. If agents ran on this relay
  before, replace it (Settings → Security, or `oar setup --new-token`).
- **Stop and start the relay once, by install type.** The restart after an
  update replaces the relay's runtime, not the supervisor that watches it,
  which keeps the version and the command line it was started with:
  - Linux under the systemd user service (a git checkout or a global
    install): nothing more; the restart after the update restarts the
    whole service.
  - A global npm install started with `oar start`: `oar stop && oar
    start`, once.
  - Windows, at sign-in or at boot (the scheduled task), with its
    supervisor: stop the relay and start it once (`oar stop`, then `oar
    start`, or sign out and in again for the sign-in entry).
  - Termux: `oar stop && oar start`, once.

  A relay that 0.9.26 or older started through `oar copilot`, or that was
  started with a manual `--token`, must be stopped and started once before
  you replace the token: its supervisor still holds the relay token on its
  command line, which other processes can read, and a notice in the web UI
  says so until then. The new supervisor passes no `--token` on, and once
  `relay-secrets.json` exists a `--token` is ignored with a warning, so
  that old token never comes back into force.
- **Restart after the update.** A relay of 0.9.26 or older left running
  after `npm i -g @oar-sh/oar` (for example when the native build failed,
  so nothing restarted it) still reads the agent SDK pins lazily under
  their old names; they now ship as `pin.json` and `pin-lock.json`, so that
  relay gets ENOENT on an SDK install or update until it is restarted.
  Restart the relay after updating.
- **Workers on `?token=` for now.** A session worker started before the
  update keeps working on the owner token in its socket's URL until the
  relay replaces it on the new build (once its session is idle) or the
  token is replaced. That `?token=` is transitional and is removed in the
  next version.

### Downgrade notes

Going back to 0.9.26: `oar update --to 0.9.26` or `npm install -g
@oar-sh/oar@0.9.26` (in a git checkout: `git checkout v0.9.26`, then a
relay restart).

- **Remove paired relays first.** In Settings → Relays, remove every
  paired relay before you go back, and pair again afterwards. 0.9.26
  cannot use keys, and it sends its own relay token to every paired relay
  it reads as using that token, at every health check. This version stores
  keyed and tokenless pairings with a fixed placeholder in their place, so
  0.9.26 sends that placeholder and gets 401 (the row shows
  *unauthorized*); an entry edited by hand would still get the token.
- **The hashed token.** 0.9.26 reads its token from `config.json`, which
  holds none any more, so it makes one up at each start and answers 401
  until you run `oar setup --new-token` there. Coming back up after that:
  the token it wrote into `config.json` becomes the relay token, the web
  UI says *The relay token was changed outside OAR* (dismiss it if this
  was you), and the token you had made in this version before going back
  no longer works.
- **Browser sessions.** 0.9.26 ignores the browser sessions table and
  reads a browser's cookie as the token, so every browser signs in again
  with the token (the one `oar setup --new-token` made there).
- **The database** needs no step: 0.9.26 opens it as it is, and migration
  0041's table stays in place, unused.

## [0.9.26] — 2026-11-11

Highlights: formulas from their delimiters only, and Settings sorted by
where they live. Replies render a formula only when it is written as
`$…$`, `\(…\)`, `$$…$$`, `\[…\]` or a fenced `math` block, so an id in
parentheses, a Windows path, a price or a shell variable stays text, a
formula KaTeX cannot read is shown as written instead of in red, and
the agent is told the notation that renders, except in Claude Cloud
chats and on the Copilot Extension engine. KaTeX moves to 0.19.1.
Theme, text scaling and the live-turn settings get an Appearance tab of
their own, and the relay name and the two restart settings move to
Relays, where an empty name shows the host name the relay goes by and a
rename made on another device shows at once. In Claude, Claude API and
DeepSeek chats a plan card comes only from a plan the agent hands over,
and a plan card shows up to 200,000 characters of the plan instead of
12,000. Archive and delete no longer fail on Linux and macOS for a
worker that has already ended, a session an agent on a paired relay
started can always report back to it, and the tmux console draws a real
terminal.

### Added

- **Fenced `math` blocks.** A code block with the language `math` is a
  displayed formula once it is closed.
- **Agents are told how to write formulas.** Once per session, the agent
  of a Claude, Claude API, DeepSeek, Cursor or Grok chat, and of a
  Copilot or OpenAI chat on the SDK engine, learns that `$…$` in a
  sentence and `$$…$$` on lines of their own render (`\(…\)` and `\[…\]`
  too), that TeX in bare parentheses or brackets does not, and that a
  dollar amount stays text. Claude Cloud chats and the Copilot Extension
  engine do not get the note. The prompt a transcript shows leaves the
  note out.

### Changed

- **Settings: an Appearance tab, and the relay's own settings on
  Relays.** Theme, Text scaling, Expand thoughts while an agent works,
  Tool lines shown while an agent works, Stream view and Show Suspend
  host action move from General to the new Appearance tab right after
  it, under one line that says they are kept in this browser; Jump to
  the end when I send a message and Messages kept per conversation stay
  in General's Reading block. Relay name moves to the top of Relays,
  above Public address, and After a relay restart, tell interrupted
  sessions to carry on and Ask after a queued relay restart has waited
  follow right below Public address; what stays of General's "This
  relay" block (Default CWD, Autostart, the Windows helper) is headed
  "This computer". Every setting keeps its value and default, and a
  remembered tab or a link to General still opens General.
- **Formulas are read from their delimiters only.** `$…$` and `\(…\)`
  inside a sentence, `$$…$$` and `\[…\]` as a display, and a fenced
  `math` block; nothing is guessed from TeX in bare parentheses or
  brackets any more. On one line `\[ … \]` needs a space inside both
  ends, so `\[1\]` and `\[x\]` are escaped brackets. A `$` opens a
  formula only where maths is written that way, so prices (`$5 and $9`,
  `$5/$10`), shell variables (`$HOME/$PATH`) and Windows paths stay
  text, and `\$` is always a dollar sign. Code spans and code blocks
  never hold a formula. A formula KaTeX cannot parse is shown as
  written, in the normal text colour, and a percent sign in a one-line
  formula is shown. A message over 100,000 characters renders no
  formulas. The rules are in
  [Formulas in replies](docs/web-ui.md#formulas-in-replies).
- **KaTeX 0.19.1.** The page loads KaTeX 0.19.1 (was 0.16.22) and its
  chemistry extension from jsDelivr, as before, now with integrity hashes;
  its auto-render script is no longer loaded. KaTeX is not in the npm
  package: a browser that cannot reach jsDelivr shows every formula as
  written.
- **A plan card comes from a plan hand-over only** in Claude, Claude API
  and DeepSeek chats. A plan-mode reply with two or more list lines no
  longer gets a "Plan ready for review" card, so a session that stays in
  plan mode no longer puts the buttons under every status reply. When the
  plan of a hand-over cannot be read, the reply stands in for it. Cursor,
  Grok, Copilot and OpenAI (BYOK) chats keep the card for such replies.

### Fixed

- **The whole plan on the plan card.** The card cut every plan at 12,000
  characters, without a mark. It now keeps up to 200,000; a longer plan
  is cut, at a line break where it can, and ends with a line that says
  how much is missing and, where the agent named it, the file that holds
  the whole plan. A cut inside a code block closes the block first, also
  in a plan file with Windows line ends.
- **Archive and delete no longer fail for a worker that has ended**
  (Linux and macOS). Archiving or deleting an idle conversation could
  answer "Couldn't stop this conversation's session" again and again:
  the relay counted the old process id of a worker that had ended, by
  then another program's, and processes that were ending by themselves.
  Those no longer count, and a process the relay may not signal no longer
  keeps it from stopping the others. A worker that really survives the
  stop still leaves the conversation as it was.
- **A session an agent on a paired relay started can always report
  back.** Its send to the session that started it was refused with
  `REMOTE_RELAY_HOP_LIMIT` when its turn also acted on a prompt from a
  session on its own relay. Another session on that relay, a third relay
  and `create_session` are still held to the limit.
- **The relay name in Settings.** An empty Relay name showed "OAR" as its
  placeholder; it now shows the host name, the name paired relays know
  the relay by then. A rename made on another device shows in an open
  Settings without reopening it.
- **The tmux console draws a terminal.** 🖥️ Inspect tmux console asked
  jsDelivr and unpkg for xterm.js versions that were never published, so
  it always fell back to plain text. It now loads `@xterm/xterm` 5.5.0
  and `@xterm/addon-fit` 0.10.0 from jsDelivr, with integrity hashes,
  and only the two scripts from unpkg when jsDelivr fails; a browser
  that reaches neither still gets the plain text.
- **A long line in a code block no longer runs under its Copy button**,
  which has a strip of its own above the first line.

### Upgrade notes

- **No migration.** As before, the relay copies its database to the
  backups folder before the first start of a new version; nothing else
  waits.
- **Sessions still on 0.9.25's worker wait one worker start.** A session
  whose worker still runs the old code is given a new worker between
  turns, as in 0.9.25: a Claude, Claude API, DeepSeek or Cursor session
  outside a git checkout before its next message, any other once its
  agent has been idle for about 10 minutes. Its agent learns the formula
  notation with the new worker, and Claude, Claude API and DeepSeek
  chats get the new plan-card rule with it.
- **Your settings stay as they were.** The Appearance settings are kept
  in the browser under the same keys, and the relay's own settings in its
  database; only their place in Settings changes.
- **Older replies follow the new formula rules** when they are shown
  again: a parenthesis 0.9.25 drew as a formula is text now, TeX
  written in bare parentheses shows as written, and a one-line
  `\[x^2\]` without a space inside its ends is read as escaped brackets.
- **KaTeX and xterm.js load in the browser,** not from the relay: from
  jsDelivr, and the two xterm.js scripts, not its stylesheet, also from
  unpkg; neither is in the npm package. A browser without access to them
  shows formulas as written and the tmux console as plain text, whatever
  the relay host can reach.
- **Mixed versions work together.** The report-back rule is checked by
  the relay the started session runs on: that one needs 0.9.26, the relay
  of the session that started it may run 0.9.25.
- **Going back to 0.9.25** needs no database step. Install it with
  `oar update --to 0.9.25` or `npm install -g @oar-sh/oar@0.9.25` (in a
  git checkout: `git checkout v0.9.25`, then a relay restart). The
  settings go back to their old places with their values; a browser that
  last had Appearance open opens General. Formulas follow 0.9.25's rules
  again, Claude plan-mode replies with list lines get cards again, and
  plan cards made on 0.9.26 keep their whole plan.

## [0.9.25] — 2026-11-09

Highlights: a media gallery, and agents that make images. Every picture,
video and file of a session is now in one place, the Media tab of the 🧠
modal, and 🖼️ Media in the ︙ menu shows those of every session of the
relay, with filters and a search; the file viewer moves through the whole
gallery. Agents drive OpenAI Image sessions through `relay_tool`: they send
pictures to edit and set the size, quality, count, format and background.
While gpt-image works, the reply shows partial previews; the composer gets
a custom size, a count, a format, a background and presets, and the
gpt-image-2.5 and 2.6 models take xhigh and max quality. Every image turn
shows what it cost, a daily cap of USD 5 per relay unless you change it
keeps image spend in check, and a failed image turn costs at most two calls
instead of up to five. The relay's memory no longer grows while several
agents stream long thinking at once.

### Added

- **Media gallery.** The 🧠 modal has two tabs, Context (where it opens)
  and Media: the session's pictures and videos as a square grid under month
  headers, three columns on a phone, with a Files tab for attached PDFs,
  audio and documents. **🖼️ Media** in the ︙ menu shows the media of every
  session of the relay, with filters (All, Mine, Agent, Generated, a
  provider, a session, Hide archived) and a search. It collects uploads,
  `@file:` pictures, generated images and the pictures agents put in their
  replies; a picture shown in several messages appears once, at its newest
  message, and a deleted local file is left out. A tap opens the file
  viewer, which now moves through the whole gallery (it loads more at the
  end) and offers **Open in session** and **Copy path / link**. The pictures
  on screen that could not load while the relay was away load again once it
  is back; one scrolled out of view waits for the next reconnect.
  Owner only: not in shared views, and no agent reads it through
  `relay_tool`, on this relay or a paired one.
- **Media index.** The relay keeps the gallery's index in its database
  (migration 0039) and fills it for older messages in the background after
  the upgrade, in short slices.
- **Agents drive OpenAI Image sessions.** `relay_tool`'s `send` and
  `create_session` take `images`, up to 4 absolute paths of PNG, JPEG or
  WebP files on the target relay, and `image`, the turn's size (any W×H
  within the model's limits), quality, count (1 to 4), output format and
  background; `update_session` with `image` sets a session's own defaults
  (migration 0040). The target relay takes only files inside the session's
  working directory or images one of its sessions generated, follows links
  to the real file, and checks each file's first bytes. Replies list the
  pictures as `images` with their paths there, and a reply without text
  reads like `1 image · 1536x1024 · gpt-image-2`. A paired relay must run
  this version (`imageInputs` in `relay_info`); an older one is refused
  before anything is sent. A new image session without a model starts on
  gpt-image-2.5-flare (else its dated snapshot, else gpt-image-2, else the
  first gpt-image model listed), and is refused when none is listed.

- **Image previews.** While a gpt-image model makes an image, the reply's
  bubble shows a timer with the size and quality, then two partial previews
  as OpenAI streams them, then the final image. Previews reach your open
  clients only, never the transcript, shared views, the media gallery or
  agents, and their files go when the turn ends.
- **Image composer.** An image chat's composer has a Custom… size (any
  W×H the model takes, checked as you type), a Count (1 to 4), a Format
  and a Background for gpt-image models.

- **What image turns cost.** Every try of an OpenAI image turn is priced
  as it ends, from the usage OpenAI reports and its published rates, and
  estimated where OpenAI reports no usage for a try that may have been
  billed; a model the relay has no price for counts at the dearest listed
  price. The reply line ends with the cost, the chat menu shows what a
  chat's images cost, and Check Usage has an OpenAI images card.
- **A daily cap for OpenAI images.** USD 5 per relay and day unless you
  change it (Settings → Providers → OpenAI; 0 is no cap). A request that
  would pass it is not sent, and once it is reached new image messages are
  refused, from you and from agents alike; estimates count toward it. A
  warning shows from 80 %. Allow for today lifts it until midnight.
- **Image presets.** Five built-in bundles of size, quality, format and
  background, and your own (Save as preset… in the composer); agents name
  one as image.preset.
- **xhigh and max image quality.** The gpt-image-2.5 and 2.6 models take
  the two higher qualities, in the composer and for agents; other models
  keep auto, low, medium and high. Sizes for gpt-image-2 and later need at
  least 655,360 pixels (1024x640), as OpenAI requires.

### Changed

- **OpenAI Image turns.** All attached images go to the edit, in order,
  not only the first, and the format and background reach OpenAI. Quality
  is checked per model family before the call (gpt-image: auto, low,
  medium, high). OpenAI gets 3 minutes for a new image and 5 for
  an edit (`openaiImageGenerateTimeoutMs`, `openaiImageEditTimeoutMs`).
- **Copilot hides image models.** Copilot's `gpt-image-*` and `dall-e-*`
  ids, which its runtime cannot serve, are left out of its model list; a
  Copilot chat on one is refused with a pointer to OpenAI Image.

### Fixed

- **An image turn costs at most two calls.** A timeout, a server error or
  a broken connection is tried once more, then the turn ends with a note
  that says whether the request may have been billed; before, the turn went
  back into the queue up to five times and ended as "Relay timeout after 5
  attempts", each attempt a new billed request. When the second try works,
  the reply notes that the first may have been billed as well. A relay
  restart during the call no longer repeats it either.
- **The relay's own image route is local only.** A paired relay's token can
  no longer call it directly, past the queue.
- **An agent's prompt header no longer reaches the image model.**
- **Relay memory no longer grows while several agents stream long thinking
  at the same time.** A few sessions thinking at length at once could make
  the relay hold more and more memory until it ran out. Thinking still shows
  live; a slow connection may skip some of the updates in between, and the
  whole thought arrives when it ends and after a reconnect, as before.

### Upgrade notes

- **The first start takes a little longer on a big database.** Before it
  listens, the relay copies its database to the backups folder, as before,
  and migration 0039 creates the media index and queues every message for
  it once: about 0.2 s per 200,000 messages on a small server. Migration
  0040 adds two columns. Nothing else waits.
- **The gallery fills in the background.** After the start the relay
  indexes the older messages in slices of about 20 ms every half second,
  in no particular order: about 3 minutes per 200,000 messages on a small
  server, longer on a phone or with long messages. Until it ends, the
  gallery shows what is indexed and "Indexing older messages… (N left)". A
  restart picks up where it stopped.
- **The daily cap for OpenAI images is on after the update**: USD 5 per
  relay and day, in Settings → Providers → OpenAI (0 is no cap). Without an
  OpenAI key nothing changes, and Check Usage shows no OpenAI images card
  until something was booked in the month.
- **Sessions still on 0.9.24's worker wait one worker start.** A session
  whose worker still runs the old code is given a new worker before its
  next message, as in 0.9.24. A Claude session's agent gets `images` and
  `image` in `relay_tool` with its new worker.
- **Mixed versions work together**, except for images across relays: a
  0.9.25 relay refuses to send `images` or `image` to a paired 0.9.24 relay
  and sends nothing, and a 0.9.24 relay cannot send them.
- **Going back to 0.9.24** needs no database step. Install it with
  `npm install -g @oar-sh/oar@0.9.24` (in a git checkout:
  `git checkout v0.9.24`, then a relay restart). 0.9.24 ignores the media
  index and the image defaults and has no daily image cap, so image turns
  are not limited there. The index's triggers stay in the database and
  queue the messages written on 0.9.24, which a later 0.9.25 indexes. To
  remove the index, drop its two triggers first, then its three tables, as
  `server/migrations/0039-media-index.mjs` describes; a table dropped
  before its trigger breaks every new message.

## [0.9.24] — 2026-11-08

Highlights: a much smaller install. The Claude and Cursor agent SDKs leave
the package, and the relay downloads the one a provider needs from npm when
it is set up or first used: the package takes about 50 MB on Linux x64
instead of about 650 MB, plus the SDKs of the providers you use. Neither the
start nor a first chat waits for the download; the chat shows "Installing
the … SDK" and runs when it ends. Copilot needs nothing downloaded. The
relay also checks each provider for new models on its own, every 24 hours
by default, announces new ones with a toast and a "New" tag, and lets you
choose per provider whether new models start on; OpenAI models can now be
picked as well. gpt-image replies above about 3 MB are no longer lost.

### Added

- **Check for new models.** The relay now asks each switched-on provider
  for its model list on its own: a minute after it starts for the
  providers that are due, then every 24 hours. Claude and Grok are asked
  only when their CLI is installed or they are signed in. Settings →
  General has a new Models section with the switch, how often (every 6 h,
  12 h, 24 h, 3 days or 7 days) and one "Check <provider>" box per
  provider, each with its last check or "Not set up". A provider whose
  list was refreshed some other way (Refresh in Select Models, a settings
  save, a sign-in, and for Copilot the look it takes when the relay
  starts) waits a full interval again, and a failed check is tried again
  after an hour at the earliest.
- **New models are announced.** A refresh that finds models it has not
  seen before shows a toast, such as "2 new Cursor models (on)", whose Show
  opens Select Models on that provider. The chat menu's Select Models has a
  dot, and each new model a "New" tag, until Select Models is opened.
- **Agent SDK rows in Settings.** The Claude, Claude API, DeepSeek and
  Cursor tabs show their SDK's state, the pinned and the installed version,
  the install log and the next automatic retry, with Install, Cancel, Retry
  and Reinstall. On a Windows relay, Settings → General → This relay has a
  "Windows helper" row for koffi, with Retry.
- **`oar sdk`, and the agent SDKs in `oar doctor`.** `oar doctor` shows the
  SDK folder and, per SDK, the pinned version, the installed one and its
  state; `oar sdk` prints the same lines. `oar sdk install
  claude|cursor|koffi [--reinstall]` installs one without the relay, for a
  headless host whose web UI is the problem.

### Changed

- **The agent SDKs are downloaded on demand.** The Claude Agent SDK (Claude,
  Claude API and DeepSeek chats) and the Cursor SDK are no longer in the
  package, which is smaller by roughly their size: about 50 MB installed
  on Linux x64 instead of about 650 MB. The relay downloads the one a
  provider needs from npm, at the version this release pins: when you
  set the provider up (a Claude login, a provider switched on, a key saved),
  at the provider's first chat, and at start for the providers in use. The
  start never waits for it, and neither does a first chat: it opens at
  once, shows "Installing the … SDK" and delivers the message when the
  install ends; a failed install shows its cause in the chat and keeps the
  message queued until a Retry in Settings, or the automatic retry,
  installs the SDK. The SDKs live in `sdks/` in the state root
  (`OAR_SDK_DIR` moves it; on Windows it must be a local folder of at most
  120 characters): about 360–370 MB for Claude on Windows and Linux x64
  and 345–350 MB on macOS arm64, most of it the Claude Code binary, and
  40–50 MB for Cursor. The pinned version and the one before are kept, and
  any folder a running session uses. An install's progress (npm's output,
  the bytes it downloads) is checked every 15 seconds: 5 minutes without
  any counts as a network failure. An install takes at most 2 hours,
  enough for the Claude SDK on links down to about 0.4 Mbit/s. A download
  that fails for want of a connection, or stalls like that, is tried again
  after 1, 5 and 15 minutes. OAR needs the npm registry once per SDK
  version and does not work offline; the host's npm config (registry,
  proxy, cafile, cache, offline settings) applies. Where a vendor has no
  build, the row says "Not available on this platform": the Cursor SDK on
  Windows arm64, both SDKs on Android under Termux (run OAR in a proot
  Debian there), 32-bit ARM and FreeBSD. See docs/install.md, Agent SDKs.
- **How an SDK is installed.** `npm ci` from a lockfile that ships with OAR,
  at exact versions, into a folder of its own that counts as installed only
  once its marker, which lists the files and their sizes, checks out.
  Installs run with scripts disabled, koffi's included. A git checkout runs
  the same agent SDK versions as devDependencies, as long as they are
  installed there (not after `npm install --omit=dev`, for example);
  otherwise, or with `OAR_AGENT_SDK_SOURCE=store`, it downloads them like
  an install. Below the pinned packages the versions can differ: the
  Claude SDK's own lockfile has newer releases of eight of them than the
  package's lockfile (@babel/runtime 7.29.13, encodeurl 2.0.1,
  eventsource-parser 3.1.1, express-rate-limit 8.7.3, jose 6.2.15,
  on-finished 2.4.2, range-parser 1.3.0, standardwebhooks 1.1.1).
- **The Copilot SDK leaves the package.** No server code used
  `@github/copilot-sdk`: Copilot workers run on the SDK that comes with the
  Copilot CLI, and the CLI resolves the extension's
  `@github/copilot-sdk/extension` import itself. Copilot needs nothing
  downloaded.
- **A plain `npm install -g @oar-sh/oar`.** koffi went with the Copilot
  SDK, so no shipped dependency has an install script any more: npm 12
  needs no `--allow-scripts`, and the **Update** button and `oar update`
  pass none. On Windows the relay downloads koffi itself (about 3 MB) for
  its lock check, with scripts disabled like the SDKs: its binary comes
  prebuilt in `@koromix/koffi-win32-<arch>`.
- **The Windows lock check without koffi.** Until koffi is there, a relay
  lock whose owner's start time is unknown counts as stale when it was
  written before the last boot, or when its process id now runs a program
  other than Node. A lock left by a crash or a reboot, whose process id
  Windows has handed on, no longer keeps the relay from starting, which
  matters most for a relay started at boot after an update reboot. The
  take-over of an earlier database uses the same rule. The start after
  koffi arrived has the full check again.
- `engine.io` 6.6.11 (was 6.6.9) under socket.io, from a lockfile refresh:
  a new version of a package already in the tree.
- In the Claude SDK's install: `@modelcontextprotocol/sdk` 1.32.2 (was
  1.30.0), pinned there as the SDK's peer, with `hono` 4.13.17 (was
  4.13.9), `@hono/node-server` 2.1.6 (was 2.1.0), `fast-uri` 3.1.9 (was
  3.1.8) and `ip-address` 10.7.6 (was 10.4.0). All are new versions of
  packages that were already in the tree; no package was added.
- **Whether a new model starts on is yours to choose.** Every Select
  Models tab, Copilot and OpenAI included, starts with "Turn new models on
  automatically", on by default. Models that are off today stay off; only
  models found from now on follow the switch. A new effort level of a
  Copilot model follows the model's other levels.
- **A model you turn off stays off.** Each provider now remembers every
  model it has offered and whether it is on. Unticking everything leaves
  the default model on instead of turning every model back on; a model that
  leaves the list and comes back keeps its state; removing a Cursor,
  DeepSeek, Claude API or OpenAI key and adding one again finds the models
  as they were. When every model you turned on has left the list, the
  default model stands in and the provider's tab says so. The pickers show
  the same models after the upgrade as before.
- **OpenAI models can be picked.** The Select Models OpenAI tab lists the
  key's models with checkboxes, like the other providers; after the
  upgrade all of them stay on.

### Fixed

- **gpt-image replies above about 3 MB were lost, and the turn was billed up
  to five times.** The relay checked the base64 of a generated image with a
  regular expression over the whole string. V8 stops optimising regexps once
  a process has generated more than 1 MB of regexp code and holds more than
  16 MB of executable memory, which a relay reaches after some uptime; the
  unoptimised check then overflows V8's regexp stack at 4,194,304 characters
  with "Maximum call stack size exceeded", the reply was answered as a
  provider outage, and the queue retried the paid generation four more times
  before "Relay timeout after 5 attempts". The base64 and data-URL checks on
  the relay's image paths (OpenAI replies, generated images, edit
  attachments) are character loops now; a reply the relay cannot process
  after the provider answered 2xx fails the message at once, with the reason
  and a note that the generation was billed, instead of being requeued, and
  the error is logged with its stack.

### Upgrade notes

- **The first Claude or Cursor chat after the update may wait.** The new
  relay downloads the agent SDKs of the providers in use at its first start,
  in the background, once: about 360–370 MB for Claude (345–350 MB on
  macOS arm64) and 40–50 MB for Cursor. A chat that comes first shows
  "Installing the … SDK" and runs once the download is done. A host that
  cannot reach the npm registry, or a mirror set in its npm config, cannot
  run Claude, Claude API, DeepSeek or Cursor chats on this version.
- **Sessions still on 0.9.23's worker wait one worker start.** A session
  whose worker still runs the old code is given a new worker before its
  next message, so the first message after the update waits for that start
  instead of failing.
- **No migration.** As before, the relay copies its database to the
  backups folder before the first start of a new version.
- **Going back to 0.9.23** needs no database step. Install it with
  `npm install -g --allow-scripts=koffi @oar-sh/oar@0.9.23` (in a git
  checkout: `git checkout v0.9.23`, then `npm ci`). 0.9.23 does not use
  `sdks/` in the state root; delete it once no 0.9.24 relay runs. Model
  choices made on 0.9.24 do not go back with it: for Claude, Claude API,
  Cursor, Grok and DeepSeek, 0.9.23 shows the models that were on at the
  update, and OpenAI offers every model again; Copilot keeps its choices.

## [0.9.23] — 2026-11-07

Highlights: a dependency round. The Copilot, Claude and Cursor SDKs, zod,
express, socket.io, ws and better-sqlite3 move to newer releases:
the tree holds one zod, without CVE-2023-54404, and one express, and
prebuild-install, which is no longer maintained, is gone. OAR's package has
no install script any more, which package scanners flag. On Termux, 32-bit
ARM and FreeBSD, run **`oar build-native`** once after updating to this
version: it builds the SQLite binding, and later updates build it
themselves.

### Added

- **`oar build-native`.** better-sqlite3 13 ships its SQLite binding for
  Linux, macOS and Windows on x64 and arm64. On Android under Termux, 32-bit
  ARM and FreeBSD, `oar build-native` compiles it in the installed package
  (Python 3, make and a C++ compiler; on Termux `pkg install python clang
  make`). The **Update** button and `oar update` run it there themselves
  before the relay restarts; a build that fails ends the update in an error
  and leaves the running relay alone. Elsewhere it has nothing to do, so an
  installer may run it everywhere. A relay started without the binding says
  which command to run and exits instead of printing a stack trace.
- **What the agent SDKs contact.** docs/providers.md lists the services the
  Copilot, Claude and Cursor SDKs and their CLIs talk to, and what the
  Statsig client inside the Cursor SDK does.

### Changed

- **No install script.** OAR's package has no `preinstall` any more. From
  0.9.14 to 0.9.22 it copied the data a relay before 0.9.14 kept inside the
  package out before npm deleted it. npm 12 never ran it without
  `--allow-scripts`, and package scanners flag every package that has one.
  A copy those versions made is still taken over at the next start.
- **`--allow-scripts=koffi`.** better-sqlite3 13 has no install script, so
  a manual install with npm 12 is now
  `npm install -g --allow-scripts=koffi @oar-sh/oar`; the installers, the
  **Update** button and `oar update` pass it themselves.
- **No terminal console.** The optional `tty-console` dependency is gone,
  and neo-blessed with it. A relay started in a terminal prints its log
  lines, each with its time, as under a service; routine worker lines are
  no longer held back.
- **Express 5.** The file routes take express 5's syntax and serve the
  same paths. Static JavaScript is served as `text/javascript`.
- `better-sqlite3` 13.0.3 (was 12.11.1); `prebuild-install`, which is no
  longer maintained, and its subtree are gone. New in the tree:
  `node-addon-api` 8.9.2, the headers of the source build.
- `express` 5.3.0 (was 4.22.3), the major the MCP SDK already used: one
  express instead of two, and array-flatten, mime 1 and the rest of express
  4's subtree are gone.
- `@anthropic-ai/claude-agent-sdk` 0.3.319 (was 0.3.304; bundled Claude
  Code 2.1.319). The key chats (DeepSeek, Claude API) also pin the
  cloud-sessions token and the two new switches that would let a folder's
  settings widen which certificates Claude Code trusts.
- `@cursor/sdk` 1.3.1 (was 1.0.38). Its context-compaction summaries are
  not shown yet.
- `@github/copilot-sdk` 1.0.29 (was 1.0.23; bundled Copilot CLI 1.0.107)
  and `zod` 4.6.7 (was 4.4.3): one zod in the tree, without
  CVE-2023-54404 (GHSA-mrhx-c7xc-m3w5).
- `socket.io` 4.8.4 (was 4.8.3) and `ws` 8.22.1 (was 8.21.3). `uuid` is
  gone: Node's `crypto.randomUUID()` makes the same ids.
- package.json names its author and its bug tracker.

### Upgrade notes

- **From 0.9.13 or older, copy the data out of the package first.** A relay
  before 0.9.14 could keep its database, uploads and config inside the
  package folder, which `npm install -g` deletes, and this version no longer
  copies them out. Copy `data/`, `uploads/` and `config.json` from the
  installed package's `server` folder into a new folder under
  `rescued-package-data` in the data folder (for example
  `~/.oar/data/rescued-package-data/before-update/`); the first start takes
  them over. From 0.9.14 on there is nothing to do.
- **Termux, 32-bit ARM, FreeBSD: the update from 0.9.22 needs
  `oar build-native` once.** The Update button and `oar update` of 0.9.22
  install 0.9.23 but do not build the binding, so the relay stops at its
  first start on 0.9.23: its log names the command, and the page cannot
  reach the relay. In Termux run:

  ```sh
  pkg install python clang make
  oar build-native
  oar start
  ```

  Later updates build the binding themselves, before the relay restarts.
- **Linux needs glibc 2.34 or newer,** for example Debian 12, Ubuntu 22.04
  or RHEL 9. The SQLite binding better-sqlite3 13 ships for Linux on x64
  and arm64 needs it, and a binding built with `oar build-native` would not
  be used there. On an older system a relay that updates to 0.9.23 stays
  down at its first start and says to update the operating system; stay on
  0.9.22 until the system is updated.
- **No migration.** Going back to 0.9.22 needs no database step.

## [0.9.22] — 2026-11-05

Highlights: questions that don't block move into the chat header. A **📓**
icon with a count opens them, urgent ones first, and the turn that asked
keeps one line, "📓 Question for you", in place of the card. Settings →
General reads as five headed sections, with three new choices: whether
thoughts start open while an agent works, how many tool lines a working
agent shows, counted per agent so a busy sub-agent no longer pushes out the
main agent's lines, and a stream view that shows a turn's thoughts and tool
calls in the order they happened. While a turn runs, the page's poll leaves
out what it already holds, and an idle relay and its workers wake far less
often. Claude sessions now ask you in a **Safety check** card, which only
you can answer, before removals and other asks Claude Code marks as
person-only.

### Changed

- **📓 Questions in the chat header.** A conversation's questions that don't
  block sit behind a 📓 icon with a count, first among the header icons (in
  ︙ when the header runs out of room). It opens a list under it with the
  full cards, urgent ones first with their details open, and what was
  answered in the last day below; answering keeps the list open. On a phone
  the list spans the width over a dimmed page, with half-width buttons. While
  an urgent question waits, 📓 and the Inbox show the urgent count in red.
  The Inbox's link to a session opens it with 📓 at that question. Each ask
  now remembers the turn that asked it (migration 0037).
- **A question leaves one line in the turn that asked it.** The cards of
  questions that don't block no longer sit at the end of the conversation;
  the reply of the turn that asked shows a one-line "📓 Question for you"
  instead (live while it runs, "Answered: …" once answered), and a tap opens
  📓 at that question. A question asked for another session, carried over by
  a compaction or from before this version stands as one line at the end
  while it waits.
- **Settings → General in headed sections.** The tab reads as five groups,
  Appearance, Reading, Turns and tasks, This relay and Updates, instead of
  one long column. Each relay-wide row now says it is a setting of this
  relay; the per-browser rows keep "Saved in this browser."
- **Thoughts open or closed by your choice.** Settings → General →
  Appearance has "Expand thoughts while an agent works" (on by default), with
  a 💭 Thoughts mirror in the 🧠 modal. It decides whether thoughts start open
  in the live turn, in live sub-agent bubbles and in the sub-agent viewer,
  finished thoughts there included. An open live thought keeps a one-line
  header to fold it by; a thought you fold or open by hand stays that way
  while more text streams in. A finished reply's 💭 fold stays closed as
  before.
- **The main agent's tool lines stay while sub-agents work.** The live
  bubble's tool list is capped per agent now, the main agent and each
  sub-agent apart, so a busy sub-agent no longer pushes the main agent's
  lines out. Settings → General → Appearance has "Tool lines shown while an
  agent works": 50 by default, 10 to 500 or no limit. The relay sends the
  running turn's newest lines per agent as the page's setting asks (50 when
  it does not say, 500 at most), and for a finished turn the main agent's
  newest 200 and each sub-agent's newest 50 (it sent the first 48 of the
  whole turn). A sub-agent bubble that holds as many lines as the setting
  shows "50+ steps".
- **Stream view: a turn in the order it happened.** Settings → General →
  Appearance has "Stream view" (off by default), with a 🧵 mirror in the 🧠
  modal. When it is on, an agent turn's thoughts and tool calls show as one
  list in the order they happened, live and in the finished message, with
  the reply last. For Copilot, Cursor and Grok, tools and thoughts stream in
  arrival order and the reply comes after them. The relay now numbers a
  turn's thoughts and tool lines in one sequence (migration 0038); turns
  recorded before that keep the grouped layout. A finished turn whose main
  agent ran more than 200 tool lines says how many earlier ones it left out.
- **The live poll leaves out what the page already has.** While a turn
  runs, the page asks for its conversation about once a second. It now
  names the finished replies whose tool lines and thoughts it already holds,
  and the relay leaves those out unless they changed since (a busy window:
  about 6 KB per poll instead of over 200 KB). Opening a conversation,
  paging back and every other load still get everything.
- **An idle relay and its workers wake far less often.** The relay no
  longer polls its queue twice a second: a write that makes a message
  deliverable wakes delivery at once, through triggers on the queue table.
  A retry or a usage-limit hold gets a timer for the moment it ends, and a
  10 s poll stays as a backstop. A gate lifting (relay resumed, restart
  cancelled, tunnel connected, a kill's grace over, a worker replacement
  done) wakes delivery too. The CLI status, the share-viewer prune and the
  worker prime run only while there is something for them to do. Each
  worker has one keepalive instead of two 10 s timers, and it beats every
  30 s while idle, on a relay that supports it. A silent worker now counts
  as gone after 90 s instead of 30 s. Workers and relays of older versions
  keep working with the new ones.
- **Claude sessions ask you before removals and other asks Claude Code
  marks as person-only, instead of allowing them.** Such an ask, for
  example an `rm -rf` of the working folder, used to be approved by the
  relay like every other ask. Now a **Safety check** card, in the session
  and in the Inbox, shows Claude Code's reason
  and then the whole command, each line behind `│`, with hidden or
  reordering characters shown as `\u{…}`. It offers **Allow once** and
  **Deny**, takes no typed reply, and only you can answer it: no agent,
  of this relay or another, sees it among a session's questions or may
  answer it. It allows only that one call and adds no rule. A denial, no
  answer within the question timeout, a stopped turn or a relay that
  cannot show the card all leave the command unrun, and a command too long
  to show is refused without a card. Other asks are still allowed as
  before.

### Upgrade notes

- **Two small migrations.** 0037 adds the asking turn to each ask and 0038
  the sequence number to a turn's thoughts and tool lines, with an index;
  neither rewrites the rows already there. As before, the relay copies its
  database to the backups folder before the first start of a new version.
- **Every session worker is replaced once after the update,** as in
  0.9.21: once its session is idle and its CLI has ended, usually some 10
  minutes after its last turn. A Claude session shows the **Safety check**
  card once its worker runs 0.9.22. Nothing needs to be done.
- **Mixed versions work together.** A 0.9.21 worker on a 0.9.22 relay keeps
  its 10 s beat, and a 0.9.22 worker on a 0.9.21 relay beats every 10 s.
  Paired relays of both versions keep working with each other.
- **No new dependency.** Going back to 0.9.21 needs no database step: it
  leaves the new columns and the index alone.

## [0.9.21] — 2026-11-01

Highlights: the chat screen is more compact. The mode, model, effort,
context window and billing of a chat move behind **⚙** in a slim label row
above the message box, such as `🔒 Opus 5.5 · high · Auto`. The header menu
is now **︙**, and the header's icon buttons stay there while there is room
and move into it when there is not. Spacing is about halved across the app,
with controls and hit areas at 28 px. Back and forward walk through the
conversations you opened, with `?conv=<id>` in the address bar, and back
closes what is open on top first. A pinch, Ctrl/⌘+wheel or Text scaling
zooms the whole app, not only the text. A phone held sideways keeps the
phone's layout. A session group folds while one of its chats is open, the
filter row folds or unfolds all groups at once, and a group's name takes
its sessions' colour. The origin, watched and scheduled pills of a sidebar
row become one **ⓘ**. After a deploy, the relay replaces each session worker
still on the old code once its session is idle, so a restart no longer
leaves old worker code running.

### Added

- **Chat settings behind ⚙ in the composer.** A slim label row above the
  message box holds **⚙**, a label that says what the next message runs
  with (model · effort · mode, such as `🔒 Opus 5.5 · high · Auto`, with the
  context window added when it is not the model's default), the billing pill
  of a Claude chat, the file browser, **📎** and, on a desktop, **🙂**. **⚙**,
  or a tap on the label, opens the settings: **Mode**, **Model** with the
  lock note under it, **Effort**, **Context window**, **Billing** and
  **🧠 Context usage**. A tap on one part of the label opens them at that
  field, and the **Subscription** or **API key** pill at **Billing**. On a
  desktop they open as a popover above the row, on a phone as a sheet from
  the bottom; **✕**, Escape, a tap outside or back closes them. An image
  chat shows **Quality** and **Image size** in place of Effort and Context
  window; a Claude Cloud chat has only **Model**. The label reads **Auto**
  for the autopilot mode (the settings keep the full name) and **Plan 🔒**
  on a plan-only session.
- **Back and forward through conversations.** Each conversation you open is
  one step in the browser's history, with `?conv=<id>` in the address bar,
  so back and forward walk through them, and a reload or a copied address
  opens that conversation. The tab's title is the conversation's title.
  Back first closes what is open on top: the session list on a phone, the
  Inbox or Status view, the composer's settings, the **︙** menu, a row's
  menu, dialogs, the git, tmux and annotate views, the watch and schedule
  panels, the emoji picker and the Change CWD folder list. On a phone, back
  from the first conversation you opened shows the session list, then the
  installed app's *Press back again to close the app* as before.
  - A link to a conversation the relay does not know (deleted, or a wrong
    id) clears the view with a notice and keeps the last conversation; back
    and forward step over it from then on, and nothing opens by itself until
    you pick a conversation. A link to an archived conversation shows its
    title.
  - No address is written before the first conversation shows, so a link
    survives an early tap. A jump from the Inbox to a question replaces the
    history entry instead of adding one.
  - A notification tap still opens `?push_conv=<id>`; the address then
    reads `?conv=<id>`.
- **Zoom scales the whole app.** A pinch, Ctrl+wheel (⌘+wheel on a Mac) or
  **⚙️ Settings → General → Text scaling** now zooms text, buttons,
  spacing, the sidebar, menus and dialogs alike, so the layout keeps its
  proportions; at 100 % nothing changes. Popovers and sheets are placed
  anew on a change. The new-chat dialog's selects and inputs follow the
  zoom too (they stayed at the browser's fixed 13.33 px).
- **A phone held sideways keeps the phone's layout.** The header is one
  line. While the keyboard is up, the composer's label row folds into a
  floating **⚙** that opens the settings and keeps the keyboard up, and the
  background-task line into a floating **🤖**; both come back when the
  keyboard goes down. Picking a conversation closes the session list and
  does not bring up the keyboard (a long press does not pick). The **︙**
  menu gains entries for the watch list, the schedules and the origin.
- **Fold a group with its chat open, and fold all.** A group folds even
  while one of its sessions is open; that session stays under the folded
  head until you open another one, and opening a member of a folded group
  leaves it folded. A drop on that kept row is a drop on the folded head.
  While the list has groups, the filter row has a fold-all button: **➖**
  folds every group, **➕** unfolds them all once all are folded. It counts
  as your own choice for each group and is disabled while the list is
  filtered. The Archived view keeps its folds apart from the live list.
- **A group's name takes its sessions' colour:** red while one waits for
  you, bright green while one works, dark green while one is idle with its
  session ready, else the plain title colour. Archived heads stay muted.
- **ⓘ on sidebar rows.** The origin, watched and scheduled pills of a row
  fold into one **ⓘ** in its second line. Its menu lists each with its
  action: *Started by an agent in "…"* (or *on relay "…"*), which opens
  that conversation or the session on the other relay, *Watched by …* with
  the watchers' names, and *Scheduled · next …* (or *N schedules · next
  …*). A member under the head row of the session that started it leaves
  the origin out.
- **Session workers are recycled after a deploy.** Every worker states the
  build id (version and commit) it started on; a worker on another build than
  the relay, or one too old to say, is stopped and relaunched by the relay
  once it is idle, the way **Change CWD → 🚀 Set new CWD and (re)launch**
  does, so a restart no longer leaves old worker code running. An archived conversation's worker is
  stopped for good. `/api/status` and the About modal show which build each
  worker runs.
  - Idle means no running turn, open question card, compaction, background
    task or message on its way in, and the worker's CLI has ended. A CLI
    ends by itself about 10 minutes after the last delivery or turn, so a
    session is usually replaced some 10 minutes after its last turn. A
    worker too old to say whether its CLI runs is replaced after 10 minutes
    without a delivery or turn end. At most two are replaced at a time, one
    start every 3 seconds, and each session once per relay build.
  - Nothing is lost: the new worker resumes the native session, and a
    message sent meanwhile waits and goes to the new worker. A Cursor
    session is the exception for background shells and tasks, which its SDK
    does not report: only the 10-minute quiet window protects them.
  - **About OAR** shows *Workers: 14, all on this build* or *Workers: 14,
    3 on an older build*. `/api/status` gives the relay's `buildId` and,
    per worker, `buildId`, `startedAt` and `stale`, and the recycle's
    `staleCount`, replacements and the sessions it waits on with the reason.
    relay_tool's session items carry `worker { kind, buildId, stale }`.
    The relay log has `[worker-recycle]` lines for each replacement and,
    at most once a minute per session, what it waits for.
  - A Claude Cloud worker opens its event stream from the stored cursor at
    start, so turns the cloud session starts by itself are followed after a
    replacement too. New worker route `GET /api/claude-cloud-session`.
  - The troubleshooting guide has a section, *Workers after a deploy*.

### Changed

- **The header menu is ︙, and the icon buttons move into it when the
  header is narrow.** **📍** pins and **🙈** hidden messages (while there
  are any), **🔍** search, **🧠** context usage, **📊** Check Usage,
  **☀️/🌙** Day/Night and **⛶** fullscreen stay in the header while there is
  room and move into **︙** under their full names otherwise, the last ones
  first. The menu stays inside the window, is capped in height and scrolls.
  Fullscreen is disabled where the browser has none. Relay refusals, log
  lines and help texts that named the `⋯` menu now name **︙**.
- **The open-question banner sits between the title and the header
  buttons,** so **︙** always stays at the right edge. Where room is short
  (a phone held sideways, a narrow desktop window) it shrinks to a **❓ N**
  chip; on a wider header it takes at most 40 % of the row and ends in "…".
  A long title ends in "…" too. When even the chip, **☰** and **︙** do not
  fit next to the title, as at 150 % zoom with the sidebar open, the banner
  takes a row of its own; on a phone held upright it always does.
- **About half the spacing, and 28 px controls.** Paddings, margins and
  gaps in menus, the sidebar, dialogs, Settings, cards, bubbles and panels
  are about halved, and controls that were 30 to 46 px high are 28 px, also
  dialog buttons and tabs. Every hit area is at least 28 px at 100 %: the
  row's **ⓘ**, fold, archive and delete, the live reply's **Stop** and
  **💭 📃 🛠️** follow buttons, the Previews tab's **Open**, **Copy link**
  and **Close**, the phone's header chips and the
  question banner, the sidebar head buttons, Settings fields, selects,
  checkboxes, radios and sliders, the repo browser's toolbar, the group
  picker, the dialogs' **×** and **↻**, the Relays **Add**, the Sharing
  row buttons, **Unsubscribe** and **Cancel**. Small labels and links get
  an invisible 28 px hit area: the repo browser's Focus and crumbs, tree
  rows, Sharing row titles, DeepSeek **Advanced**, the plan-only label, the
  waiting pill, the agent-exchange and activity folds and the header chips.
- **On a phone the lines under the title are one row** that scrolls
  sideways, with short labels (`↗ title`, `👁 3`, `⏰ 04:15`, the folder's
  last name), and the open-question banner gets a row of its own.
- **Dialogs on a phone keep their title** with a compact **×**; the header
  buttons no longer stretch across the width. Select Models puts its three
  buttons under the title.
- **A group's head.** One chevron **›** that turns down while the group is
  open replaces ▾/▸; focus returns to it only after a keyboard toggle, with
  a focus ring in the accent colour. A head line without a head row reads
  "<last active> · N sessions", and its pill shows only what waits, runs or
  failed. A long head drops its message count whole, then its date, instead
  of cutting them. A mouse click on **ⓘ** hands focus back without a ring.
- **Sidebar rows.** The title and the "1 open" pill share one line and only
  the title is cut short; the title and meta line keep clear of the archive
  and delete buttons. Archive and delete show on keyboard focus too. The
  filter row's archive button reads **🗄️**, and the buttons close up to the
  right when **×** or **➕** is hidden. The sidebar head follows the zoom and
  wraps instead of cutting off **Inbox** or **Install**.
- **The Claude usage warning above the composer is one line,** such as
  `⚠ Claude 94 % weekly · resets Tue 04:00`; a tap shows the full sentence.
- **A sub-agent's Stop is red and asks first** (**⏹ Stop agent**).
- **On a phone a background task's title has its own full-width line.**
- **Images in messages have no card around them.**
- **Editing a chat's title on a desktop takes the whole header row** while
  you type; the title lines, the banner and the header buttons come back
  when you are done.
- **Settings takes the focus when it opens, and Escape closes it.** The
  Settings and Plan usage tab strips fade at an edge while more tabs lie
  beyond it, and keep the selected tab in view. The Features help wraps
  long identifiers.
- **Pack guard ceilings.** The npm tarball may hold 610 entries and 9.5 MiB
  unpacked (590 and 9 MiB before); 0.9.20 had used 99.3 % of the bytes.

### Fixed

- **The archive button on a sidebar row is visible on touch screens.** It
  was invisible there but could still be tapped.
- **A ︙ entry tapped on a phone no longer closes what it opened.** The tap's
  follow-up click landed on the menu's backdrop or the new dialog and closed
  it again: About, Kill session, Check Usage, Context, Restart relay and
  Search, and the watch and schedule panels; Git changes did not open a
  diff.
- **Contrast in the light theme.** Primary buttons read at 5.19:1, red
  buttons at 4.67:1, the sidebar's "1 open" pill at 6.47:1, Settings help
  links at 6.85:1, the offline banner at 5.6:1 and the **☰** status tones
  at 4.9:1 or more. A hovered accent button gets a darker fill (6.36:1)
  instead of turning paler.
- **Status and the Inbox, closed with nothing to go back to,** show their
  empty state instead of a blank pane.
- **The OpenAI, Grok and Cursor fields in Settings look like the others,**
  and **Use a different token** and **Empty queue** are real buttons.
- **The ⚙ popover fits its width under zoom,** the full origin title shows,
  and focus is kept when the list or header is drawn anew.

### Upgrade notes

- **Every session worker is replaced once after the update.** Workers from
  0.9.20 state no build id, so 30 seconds after the relay first hears of
  one it counts as on an older build and is replaced once its session is
  idle and its CLI has ended, usually some 10 minutes after its last turn.
  About shows *M on an older build* until then. Nothing needs to be done.
  Each replacement costs one cold start on the session's next message.
- **No migration and no new dependency.** Going back to 0.9.20 needs no
  database step.

## [0.9.20] — 2026-10-29

Highlights: every plan card gets an "Approve plan" button that approves the
plan without starting the implementation and keeps the session in plan mode,
and a session can be locked in plan mode (`planOnly`) so agents cannot take
it out; plan cards are in the Inbox. Check Usage shows the tokens of every
turn for every provider: input, output, cache writes and cache reads, for
today, this month and all time, and by model. The relay backs up its database
before a new version's migrations and keeps the last two copies; `oar backup`
takes one by hand. A new database is `oar.db`; an existing install keeps
running on `copilot.db`, nothing is renamed. Under the systemd service a
restart hands the relay to systemd with its new code, waits for running turns
and keeps session workers, and `oar service` works in a git checkout. A paired
relay's approval cards in the Inbox say what they are about, a card a turn
there waits on pushes once to your devices, and the badge is current within
about 20 s. An open fold in the Inbox stays open.

### Added

- **"Approve plan" on every plan card.** It is the first button of every
  provider's card (the Copilot CLI's own list gets it too), also on cards that
  were waiting when the relay was updated. It marks the plan approved and
  queues exactly "Plan approved by the user. Do not implement. Finish only the
  plan-only steps you were given, then stop." That one turn runs in agent mode
  (plan mode blocks writes, and the plan doc may need a commit); the session
  stays in plan mode, so the next message plans again. Pressed while the plan
  turn still runs, the follow-up waits for it and runs as its own turn.
- **Plan-only sessions (`planOnly`).** An optional lock, set only when asked:
  relay_tool `create_session` with `planOnly: true` (no mode named: it starts
  in plan; another mode is refused), `update_session` with `planOnly: true`
  (with `mode: "plan"` unless the session is in plan already), or the owner's
  switch "Plan only: agents can't take this session out of plan mode" in the
  context modal, for every session. Plan mode alone never sets it.
  - An agent's `send` or `update_session` that names another mode gets HTTP
    409, code `plan_only`: "This session is plan-only; agents can't change its
    mode. Clear planOnly first, or ask the user." Nothing is queued or changed
    (an update_session dry run refuses before any Allow card). A send without
    a mode runs in the session's saved mode. An agent's mode change through the preferences route
    is refused (409), and so is any planOnly change there (403).
  - `update_session` with `planOnly: false` counts only in the same call that
    names a mode other than plan (`{planOnly: false, mode: "agent"}`). Alone,
    or with `mode: "plan"`, it is ignored, and on a plan-only session the answer says
    "planOnly unchanged: clear it in the same call as the new mode", so a client that
    sends every property as false cannot drop the lock. The owner's switch
    clears it any time.
  - The owner still changes the mode freely; the mode select shows "Plan 🔒".
    On such a session the card recommends "Approve plan" and asks "This
    session is plan-only. <label> leaves plan mode. Go on?" before "Implement
    in autopilot", "Implement with autopilot fleet" and "Stop here and prompt
    myself".
  - list_sessions and read_session show `planOnly: true`. A compaction keeps
    the lock; a turn cut by a usage limit or a restart goes on in plan, except
    the "Approve plan" turn itself. A plan-only conversation's own agent counts
    as a plan-mode caller during that turn too.
  - Migration 0035 adds `conversations.plan_only`.
  - A relay on 0.9.19 still sends its caller's mode with every `send`: a send
    from a non-plan 0.9.19 caller to a plan-only session is refused. A
    `create_session` with planOnly to a 0.9.19 relay creates the session
    without the lock and says so (`planOnlyWarning`).
- **Relay event `board_settled`.** A session's subscribers hear when one of
  its plan cards is settled, "Stop here" included, with `boardId`,
  `boardType`, `action`, `actionLabel`, `title` and `queuedMessageId`. The
  line reads:

  ```
  [relay event] session "<title>" (<id>): board_settled "<card title>" → "<label>" (action <action>, board_id <board id>, queued message <message id>)
  ```

  For "Stop here" it ends `(action exit_only, board_id <board id>, nothing
  queued)`. It is one of the default event types, also for subscriptions
  stored with the 0.9.19 default; `match` applies to its action, label and
  card title.
- **Plan cards in the Inbox.** For each session that is neither deleted nor
  archived, its newest pending plan card, with the plan folded and the card's
  own buttons (and the plan-only question); plan cards settled in the last
  day show what was chosen. They count in the badge. A paired relay's Inbox
  shows their title only, with "Open there".
- **Other relays' approval cards are easier to notice.** A paired relay's
  approval card in the Inbox says what it is about: "New session · the
  session waits", then "relay B · New session requested by 'X': title,
  model" (or loop guard, write, session settings, watch, start sessions),
  still with "Open there" only. The agent's prompt, answer or question never
  leaves its relay. Every relay now checks its paired relays about every
  20 s, even with no browser open, so the badge is current within about
  20 s. A card a turn there waits on (an approval, or a question the turn is
  blocked on) pushes once in total: its own relay pushes as before, and when
  that reached none of your devices, the first paired relay with push on
  that checks it pushes instead (`Approval waiting on relay "B"`), with no
  answer buttons; the tap opens the session there. It follows the device's
  "questions" toggle and notification settings: with previews off, an
  approval's body carries no summary, only its kind ("New session · the
  session waits"); the title names the session only with the device's
  include-title setting on.
  - `GET /api/relay-asks/remote/inbox`: approval items gain `variant` and
    `summary`; with `?push=1` (the caller can push), pending approval and
    ask_user items gain `notice` (`here|wait|you|other`), and `you` gains
    `claimed` (`now|before`). A 0.9.19 relay ignores both and never pushes
    another relay's card. New socket event `inbox_remote_changed`. A push's
    data may carry `url`. Claims are in memory; no migration.
- **The relay backs up its database before a new version's migrations.**
  At the first start of each new version (in a git checkout: of each new
  commit) it copies the database into `backups/` in the state root
  (`~/.oar/backups`, `%APPDATA%\oar\backups`; `server/backups/` in a
  checkout) before the migrations run, as one checked file named after the
  version that ran on the data, such as
  `oar-0.9.19-20261103-091500-pre-update.db`. It keeps the last two
  (`dbBackups.keep` in `config.json`; `dbBackups.enabled: false` turns it off,
  `dbBackups.dir` moves the folder) and deletes only files it wrote itself:
  hand-made backups, `MIGRATION.md` and the `backups/<time>/` folders of
  earlier moves stay as they are, and `oar doctor` lists them as not rotated.
  When the disk would keep less than max(1 GiB, 5 %) free, or the folder holds
  a `DO_NOT_TOUCH` file, the copy is skipped with a warning in the log, in
  About, in `oar doctor` and in the in-app update's log, and the start goes on.
  Plain restarts take no copy. While it runs, `oar start` says the relay is
  backing up its database. A start while `oar backup` writes a copy waits
  for it (up to 15 minutes; `oar start` says so and leaves it running), then
  makes its own in any case.
- **`oar backup [--reason <text>]`.** Copies the database while the relay
  runs, into the same folder with the same name and rotation
  (`oar-<version>-<time>-manual.db`, or the reason given).
- **About and `oar doctor` show the database file** by its full path with its
  size, and the backups: the last one, how many are kept, and the folder.

- **Tokens per turn for every provider, in Check Usage.** Every tab gets a
  **Tokens** section (today, this month, all time) and **Tokens by model,
  this month**, with fresh input, output, cache writes and cache reads apart
  and the share of input the cache served. A figure a provider does not report
  reads "—" with the reason in the section's note; 0 means reported zero.
  Copilot turns on your own OpenAI key show as their own group, "Tokens — own
  OpenAI key". **About OAR** shows each provider's tokens of all time,
  Claude, Claude API and DeepSeek included. Each turn's tokens are kept per
  run and model with the chat and go when it is deleted; the daily sums stay.
  The Claude API and DeepSeek days from before the upgrade are copied in once,
  with cache writes inside input. Both sections open expanded. Two model ids
  with one name (a dated and an undated Claude id) are one row, their tokens
  added up; pointing at the row shows the ids.
  - Detail rows in `GET /api/usage` may carry a `title`: on a merged Tokens
    by model row, `Model ids: <id>, <id>`. Those rows are sorted by name.
  - New worker route `POST /api/turn-token-usage` and tables `turn_token_usage`
    and `token_usage_days` (migration 0036). Every worker posts after each
    turn: Claude, Claude API, DeepSeek, Claude cloud, Copilot (plan and own
    key), Cursor and Grok.
  - `OAR_DEBUG_TOKEN_USAGE=1` makes the Copilot worker log each model call's
    raw token counts (no ids).

### Changed

- **No plan summary in a card's follow-up.** "Implement in autopilot",
  "Implement with autopilot fleet" and "Stop here and prompt myself" queue
  only their line; the plan is no longer repeated after it.
- **relay_tool `send` without `mode` leaves the target's mode alone.** It
  used to run the target's turn in the calling session's mode (a plan-mode
  agent put the sessions it prompted into plan mode). Name `mode` when a turn
  should run in a given one. `create_session` without a mode still takes the
  calling session's.
- **Switching between plan mode and a writing mode during a running turn
  queues the message instead of steering it in.** A steer switched the running
  turn to the message's mode, so a plan turn could gain write access halfway
  through, or a writing turn lose it. Such a message now waits and runs as its
  own turn once the current one ends; the composer reads "Queue" for it.
  Messages in a mode on the same side (agent, ask and autopilot with each
  other, or plan with plan) steer in as before.
- **A new database is `oar.db`.** The relay's database file gets the
  product's name: a database created from nothing is `oar.db` (with
  `oar.db-wal` and `oar.db-shm`). An existing install keeps running on
  `copilot.db`; nothing is renamed, and `oar doctor` and About show which file
  a relay runs on. A database brought over from elsewhere (an earlier
  install's package, `oar setup --migrate-from`) keeps its own name.
- **`oar.db` and `copilot.db` in one data folder.** When
  `oar.db` and `copilot.db` are both there, the start reads both. A
  `copilot.db` that is not newer, is empty, or holds only what a start of an
  earlier version writes (no conversation, message or other work; a few
  start-up settings) is set aside as
  `copilot.db.older-<time>`, never deleted, and the relay runs on `oar.db`.
  A `copilot.db` with newer work, or each newer somewhere, stops the start
  (exit code 78) with both files named and nothing changed: move the one not
  to go on with into a folder of your own, then start again. An `oar.db-wal`
  or `oar.db-shm` without `oar.db` stops the start too (a database renamed to
  `oar.db` later would take its pages in, losing the rows written since):
  move it into a folder of your own.
- **Migrations and `npm run deepseek:import` run by hand never create an
  empty database.** Without a path they take the relay's database in
  `server/data` (`oar.db`, else `copilot.db`); a path given must exist.
- **`oar uninstall --purge` says it deletes the database backups** with the
  state root.
- **The DeepSeek card's "Tokens by model" is now "Priced tokens by model"**:
  the cache hits, misses and output its spend estimate prices, beside the
  Tokens sections every tab gets.
- **The Claude API card's "Tokens by model" is replaced** by the Tokens
  sections every tab gets, which show cache writes apart instead of inside
  "other input". Its spend by model and the cap stay.
- **Cache writes are no longer lost** for the Claude family, Copilot, Cursor
  and Grok: the token booking keeps them apart. The older bookings (the Claude
  API spend, the DeepSeek estimate) still count them as misses, unchanged.
- **The Claude API spend no longer counts a turn twice** when Claude Code
  reported one of its results without per-model usage: the next result's
  growth used to include that turn again.
- **The systemd service restarts the relay with new code, waits for running
  turns, and keeps session workers.** A relay under the systemd user service
  hands a restart (**🌄 Restart web relay**, the **Update** button,
  `oar update`, `oar restart`) to systemd once its turns are done, which
  starts a fresh supervisor and runtime from the code on disk; before, only
  the runtime was relaunched and the supervisor kept its old code. `oar stop`
  and `oar restart` under the service now go through the relay too and wait
  for running turns (the unit stays enabled after a stop); `--now` goes
  through `systemctl --user` at once, as both did before, and so does a relay
  that does not answer. Without the service, `--now` asks the relay not to
  wait, as **Restart now** does. The relay starts its session workers in
  scopes of their own (`systemd-run --user --scope`), so a stop or restart of
  the service no longer ends them. Detached helpers the relay runs for a
  while (a provider CLI being installed, a provider login) still end with a
  full restart of the service. A stop that comes in while the restart is
  handed to systemd wins: no restart follows. On a host with cgroup v1 next to
  an unused v2 hierarchy (a bare `0::/` line) the relay still finds its unit.
- **The unit restarts a failing relay with a backoff and never gives up.**
  The relay's supervisor relaunches the first two crashes itself; then
  systemd starts it again after 2 seconds, with longer waits up to 5 minutes
  (systemd before 254: every 10 seconds). The unit has `KillMode=mixed`, so
  no runtime of a dead supervisor is left holding the port.
- **`oar service` works in a git checkout on Linux.**
  `node bin/oar.js service install` writes a unit that runs
  `node server/server.js` in the checkout, on its own config, data and logs;
  `node bin/oar.js start|stop|restart|status` go through it. A hand-made unit
  counts as the checkout's service only when its `ExecStart` runs
  `<checkout>/server/server.js`.
- **Hand-made units are left as they are.** A unit OAR did not write for this
  install (edited or written by hand, or another install's, such as the
  global install beside a checkout) is no longer written over by
  `oar service install` or `oar setup --start`, or deleted by
  `oar service remove`: they name it and change nothing. `--replace` replaces
  or removes it, keeping a copy as `oar.service.bak`. `oar service status`
  says whose the unit is, lists the drop-ins in `oar.service.d/` (your own
  settings, never touched), and says when lingering is off.

### Fixed

- **Archiving or deleting a chat whose session worker is gone no longer
  fails with "Couldn't stop this conversation's session".** The relay still
  tried to stop the worker it last knew of; on Windows that stop could fail
  on its own and answered 409 `worker-stop-failed` until a later try. A
  worker whose process has ended counts as stopped. When a stop does fail,
  the relay log says why.
- **An open fold in the Inbox no longer closes by itself.** Every change of
  a question and the minute's check of paired relays drew the Inbox anew,
  with every **Details** and plan fold closed. An open fold now stays open
  until you close it or its item leaves the list; the same for a question's
  **Details** on its card in the session.

### Upgrade notes

- **Under the systemd service, run `oar service install` after updating**
  (`node bin/oar.js service install` in a checkout) to get the new unit. A
  hand-made unit is reported and kept; `oar service install --replace` puts
  OAR's in its place, keeping a copy as `oar.service.bak` (drop-ins in
  `oar.service.d/` stay and keep applying).
- **A checkout's hand-made unit that only runs in the checkout is not its
  service.** A unit with `WorkingDirectory=<checkout>` whose `ExecStart` does
  not name `<checkout>/server/server.js` (`npm start`, a relative
  `server/server.js`) is kept as hand-made: `node bin/oar.js start` and
  `restart` refuse, and `status` says it is not for this checkout. Run
  `node bin/oar.js service install --replace` to put OAR's unit in its place,
  keeping a copy as `oar.service.bak`.
- **The supervisor of 0.9.19 keeps running until the service restarts once
  by systemd:** at an idle moment, run `oar restart --now`. That restart ends
  running turns once; after it, restarts wait for them.
- **Session workers started before that restart may stop at it, once.** They
  were started inside the service; those started afterwards run in scopes of
  their own.
- **Nothing to do for the new database name.** A relay that ran on
  `copilot.db` goes on running on it. To give it the new name, by hand and
  with the relay stopped: take a backup (`oar backup --reason pre-rename`),
  stop the relay fully (`oar stop`, or the systemd service or autostart, so
  nothing starts it again), check that no program holds the files (Linux:
  `fuser copilot.db*`; Windows: close database browsers and Explorer previews),
  make sure no `oar.db-wal` or `oar.db-shm` is there already (move one that
  is into a folder of your own), rename `copilot.db`, and `copilot.db-wal`
  and `copilot.db-shm` where they are there, to `oar.db`, `oar.db-wal`,
  `oar.db-shm`, and start again.
  `oar doctor` then shows `oar.db`. Scripts of your own that open
  `copilot.db` by path need the new name first.
- **Going back to 0.9.19 on `copilot.db` needs no step.** Migrations 0035 and
  0036 only add the column `conversations.plan_only`, the tables
  `turn_token_usage` and `token_usage_days` and an index; 0.9.19 opens the
  database as it is and ignores them, so a plan-only lock does not hold on
  0.9.19, and the tokens kept so far are there again at the next 0.9.20
  start. Turns run on 0.9.19 book no tokens.
- **Going back to a version before 0.9.20 on `oar.db`** (a new 0.9.20 install,
  or one renamed by hand): stop the relay fully, make sure no
  `copilot.db-wal` or `copilot.db-shm` is there already (move one that is
  into a folder of your own), rename `oar.db`, `oar.db-wal` and `oar.db-shm`
  (those there) to `copilot.db`, `copilot.db-wal`, `copilot.db-shm`, then
  start the earlier version. A relay still on
  `copilot.db` needs no step. Skipped, the earlier version starts on a new,
  empty `copilot.db`; back on 0.9.20 that one is set aside if nothing was done
  on it, and the start stops with both names if something was.
- **The first 0.9.20 start backs up the database.** After `oar update` or a
  `git pull` its name carries the running version and says
  `pre-update-from-unknown`, such as
  `oar-0.9.20-20261103-091500-pre-update-from-unknown.db`, though it holds the
  data of the version before: earlier versions did not record which version
  ran on the data. After an in-app update it carries the version before. The
  time in a backup's name is UTC. It needs
  free space for one more copy of the database; `oar doctor` shows the
  result. Backups made by hand before (`copilot-pre-*`, `main-*`,
  `oar-pre-*`) stay where they are and are never counted or deleted.
- **After going back to an earlier version and up again, run `oar backup`
  before the upgrade:** versions before 0.9.20 do not record that they ran,
  so the second upgrade sees no version change and takes no copy.
- **To restore a backup:** stop the relay, move the live database files
  (`oar.db*` or `copilot.db*`) into a folder of your own, copy the backup into
  the data folder (it is one file, no `-wal` or `-shm`), and start the version
  the data is of. Name it as that version runs on it: `copilot.db` for a
  version before 0.9.20, else the name the relay ran on. A
  `pre-update-from-unknown` backup holds the data of the version before the
  one in its name. Open a backup only read-only
  (`sqlite3 'file:<backup>?immutable=1'`).

## [0.9.19] — 2026-10-27

Highlights: a relay that runs out of memory is restarted instead of staying
down. Its runtime starts with a heap limit, set with `heapLimitMb` in
`config.json`, and writes one heap snapshot when it nears that limit; a
snapshot holds the relay's auth token and API keys, so never share one as it
is. Agent sessions can use the providers a relay update added without a
restart of their own, and Copilot refuses another provider's model id before
it creates anything.

### Fixed

- **A relay that runs out of memory is restarted.** A relay runtime that ran
  out of memory ended the relay for good. Its supervisor took the
  out-of-memory abort for a clean stop and exited 0, which systemd does not
  restart. The runtime is now relaunched like any crash. It starts with a heap
  limit (60 % of RAM, 2048–8192 MB, set with `heapLimitMb` in `config.json`)
  and writes one heap snapshot to `diagnostics` in the data directory when it
  nears that limit. A heap snapshot holds the relay's auth token and API keys:
  never share one as it is. The status log shows its memory every 10 minutes
  and when the heap passes 80 % of the limit.
- **`relay_tool` takes any provider id.** Agent sessions started before a
  relay update refused the providers the update added (such as `deepseek` and
  `claude-api`) in `relay_tool`'s `create_session` and `send`. The tool now
  takes any provider id; the relay checks it against its current list and
  names that list when it refuses one.
- **Copilot refuses another provider's model id before creating anything.** A
  Copilot session given another provider's model id (such as `claude-opus-5-5`
  for Copilot's `claude-opus-5.5`) was created and then refused with
  `CURSOR_MODEL_REQUIRES_NEW_CONVERSATION`. Copilot now refuses such an id
  with `COPILOT_MODEL_UNAVAILABLE` and the close match before anything is
  created, and a first prompt refused after `create_session` made the session
  names that session.

### Upgrade notes

- **Agent sessions started before 0.9.19 keep their provider list:** their
  workers keep running through the update, with the `relay_tool` they
  started with. That list is the one 0.9.19 has, so nothing changes now; it
  lacks the providers a later update adds until the session's worker
  restarts, for example after **☠️ Kill session** in the `⋯` menu.

## [0.9.18] — 2026-10-26

Highlights: Claude chats can run on a Claude Console API key. Claude API is
a provider beside your subscription, with an optional monthly spend cap and
a card in Check Usage with the estimated spend. A Claude chat can switch
between the subscription and the key and keep its Claude Code session, also
when it is paused at the usage limit. The relay's agent tool is now called
`relay_tool`. DeepSeek and Claude API chats start with all hooks off, and a
subscription chat no longer runs on an API key that Claude Code's settings
hand it.

### Added

- **Claude API: Claude chats on a Claude Console API key.** A provider
  beside Claude (your subscription), billed to the Console organisation
  the key belongs to.
  - Settings → Providers → Claude API holds the key, the switch, the
    default model and an optional monthly spend cap in US dollars. The key
    is stored on the relay host and never shown again: the tab only says
    that one is saved. Any `sk-ant-` Console key is taken; Claude login
    and session tokens and Admin keys are refused when you save. A key
    Anthropic itself refuses stays saved, and the tab's status line says
    so until a save or Refresh models goes through. A cap the field cannot
    take is named under the field.
  - The relay lists the key's models from Anthropic when the key is saved,
    when Claude API is switched on again, and on Refresh models. Until
    then it offers the Claude tab's models.
  - Commit attribution, the background command limit, the effort levels
    and the compaction window stay on the Claude tab, shared by both; the
    Claude API tab links there.
  - New Chat offers Claude API, Select Models has a Claude API tab, and
    its chats show a gold "Claude API" pill and "🔒 Session locked to
    Claude API models."
  - A turn that Claude API refuses or could not run ends with buttons:
    Claude API settings (at the cap field when the monthly cap is
    reached), Switch to subscription, Add funds, Console billing or
    Console limits, as fits the reason.
  - When the relay refuses to start a Claude API chat (the monthly cap, no
    key, switched off), New Chat stays open with the reason, Claude API
    settings, and Start on subscription, which starts the same chat on
    the Claude provider; on a phone the dialog scrolls to it.
- **Switch a Claude chat between your subscription and the Claude API
  key.** `POST /api/conversation/:id/billing` moves a chat between
  `claude` (the subscription) and `claude-api` (the saved key). It keeps
  its Claude Code session.
  - In the browser, a Claude chat has a `Subscription | API key` toggle
    under the lock note while Claude API is on with a saved key. It says
    what a pending switch waits for, and why a side cannot be chosen; at
    the monthly cap it says the chat stays on the subscription, and so
    does the usage-limit banner.
  - The switch applies from the next turn: a running turn finishes on the
    billing it started on. Messages already queued run on the new one.
  - The relay restarts the chat's Claude Code between turns. It waits
    while a turn, a question, a compaction or a background task is still
    running.
  - The transcript notes each switch. The first turn on the key has no
    prompt cache and costs more.
  - The switch is refused, with the reason, when the key is missing or
    Claude API is off, when the monthly cap is reached, or when the
    chat's model is not on the target's model list.
- **Switch this chat to API key at the usage limit.** When a subscription
  chat is paused at the Claude usage limit, the banner offers the switch
  if the chat may move to the key. The paused turn then carries on on
  the key at once. Nothing switches by itself.
- **Agents can switch a Claude session's billing.** `relay_tool` `send`
  takes `provider` (`claude` or `claude-api`) for a Claude session. The
  other billing switches the session together with the message:
  - in one call, so a refused switch sends nothing and a refused message
    switches nothing;
  - the approval card says "Switches billing to API key";
  - a relay from before this version refuses it and sends nothing.
- **A Claude API card in Check Usage.** It shows what this relay's turns
  on the Claude API key are estimated to have cost today and this month,
  per model, with the tokens, and the monthly cap as a bar when one is set.
  - The figures are Claude Code's own estimate from its price table, so
    sub-agents, compaction and web search are in them. The Console's
    billing page (linked) has the real figures and the balance.
  - Days and the month follow the relay's time zone, and the cap starts
    over at local midnight on the 1st.
  - Tokens Claude Code has no price for show as "no price known" or
    "estimate incomplete", never as $0.
  - Turns paid from a Max or Team plan's subscriber API credit are counted
    too; OAR cannot see that credit.
  - The card stays while a key is saved, also with Claude API switched
    off, so the month's spend stays in view (DeepSeek's card goes with the
    provider).
- **A monthly cap for Claude API.** Once this month's estimate reaches the
  cap set in Settings → Providers → Claude API:
  - a new turn on the key does not run: the chat gets a note with the code
    `relay.claude-api-cap-reached`. A turn Claude Code starts by itself,
    when a background task reports back, gets the note and that chat's
    background tasks are stopped as soon as the relay hears of the turn,
    since each report would start another such turn; the turn itself is
    stopped when the worker takes the stop. Its first request may already
    be billed, and a short turn can end before the stop arrives. The note
    also mentions tasks no stop reaches, since they can keep starting such
    turns and keep a switch to the subscription waiting. The note comes
    once per chat until the cap clears, a Claude API setting is saved, or a
    turn of that chat runs on the key again. The same stop applies when
    Claude API has no key or is switched off;
  - a switch to the key is refused;
  - an agent's send to a session on the key and a new Claude API chat (New
    Chat or an agent's `create_session`) get 409 `CLAUDE_API_CAP_REACHED`,
    and nothing is queued or created.

  A turn that is already running finishes. A turn's cost is booked when it
  ends, so running turns can take the month past the cap. The cap counts
  only the priced part of the estimate. If the spend cannot be read, the cap counts as
  reached. Console spend limits still apply on top.

### Changed

- **A send does not switch a Claude chat's billing.** A message that
  names the other billing gets 409 `CLAUDE_BILLING_SWITCH_REQUIRED`
  (before, a Claude API chat ignored `provider: "claude"`). A message
  from a page that still showed the other billing gets 409
  `CLAUDE_BILLING_CHANGED`. Its text goes into the chat's draft, so the
  page, and a send replayed from the offline outbox, lose nothing. The
  outbox keeps the text only, not attachments.

- **No hooks or status line run in DeepSeek chats.** In 0.9.17, Claude Code
  in a DeepSeek chat ran the hooks and the `statusLine` command of
  DeepSeek's settings folder, of the chat folder's `.claude/settings.json`
  and `settings.local.json`, and of plugins, as the relay's user with the
  DeepSeek key in their environment; a folder's `SessionStart` hook ran
  before the relay had pinned the endpoint and key. Now those chats start
  with all hooks off, and so do Claude API chats. The setting is on Claude
  Code's command line, so it is in force from the start, and a folder's
  settings can't turn it back on (`scripts/claude-cli-hooks-proof.mjs`
  shows it on the bundled Claude Code). Hooks in managed settings still
  run. Chats on your Claude login keep their hooks and status line. The
  agent's own commands can still read the key; the relay redacts it in
  what it shows.
- **The relay's agent tool is now called `relay_tool`.** It was
  `remote_relay`, and it is listed under the new name on every provider
  (Claude's `mcp__relay__relay_tool`), with the same actions and fields; the
  docs and the agents' instructions use it too. OAR's own MCP server, which
  Grok and the Copilot extension engine use, still runs a call to
  `remote_relay` but no longer lists it. Tool lines written under the old
  name still show as this tool.
  - If your own instructions, permission rules or hooks name `remote_relay`
    or `mcp__relay__remote_relay`, change them to `relay_tool` or
    `mcp__relay__relay_tool`: outside OAR's MCP server the old name is
    refused.
- **A subscription chat never runs on an API key.** Claude Code takes an
  API key over your Claude login when one of its settings hands it one:
  - `env.ANTHROPIC_API_KEY` in `~/.claude/settings.json` or the chat
    folder's `.claude/settings*.json`;
  - an `apiKeyHelper`;
  - a Console login.

  Until now such a chat ran on that key and billed the key's owner. Now
  the turn stops at Claude Code's start, with a note naming the source
  and the setting to remove. At most one model request, sent a moment
  after that start, can go out first.

- **The docs cover Claude API.** The providers guide has a Claude API
  section: the key, the models, the shared `~/.claude`, the billing switch
  and when it applies, what fails closed, the monthly cap and the
  subscriber API credit. The web UI, configuration, security,
  agents-together and troubleshooting pages, the README, the server
  README and DEVELOPING.md (the worker and its live check) cover it too,
  and the feature tracker has a Claude API page. Troubleshooting has two
  known gaps:
  - a key that is not tied to a workspace gets HTTP 400 from Anthropic;
    for now, create the key inside a workspace (naming the workspace in
    OAR is planned);
  - a model Claude Code has no price for (currently Claude Haiku 5.5)
    shows "no price known" on the Claude API card, and its tokens are left
    out of the estimate.
- **Corrections to the 0.9.17 notes:**
  - DeepSeek's budget bar changes colour at 50 % and 75 % of the budget
    and turns red at 90 %; the notes said amber near it and red over it.
  - The composer's context chip shows DeepSeek's 1M window (1,048,576
    tokens) as `1.05M`.
  - The `preview` tool's hint to bind a dev server to 127.0.0.1 reaches
    only sessions that have the tool (Claude, Claude API, DeepSeek, Cursor,
    and Grok and Copilot's Extension engine through OAR's MCP server), not
    every provider. Copilot's SDK engine, and those two when the relay runs
    with `OAR_MCP_SERVER=0`, are taught the preview API without it.

### Upgrade notes

- **Downgrading to 0.9.17:** first switch Claude chats on the Claude API
  key back to Subscription. 0.9.17 does not know Claude API, so a chat
  left on the key runs as a Copilot chat there. That now includes a chat
  that started on the subscription and was switched to the key. 0.9.17
  ignores the new database columns and tables. The two triggers on the
  queue table keep stamping its new column there, which does no harm.
- **Downgrading to 0.9.17 turns hooks back on in DeepSeek chats:** they
  run the hooks and status line of their settings folders again.

## [0.9.17] — 2026-10-25

Highlights: DeepSeek is a provider of its own. Paste a DeepSeek API key and
New Chat offers DeepSeek's models, with all four modes, tools, question
cards, sub-agents and reasoning effort, the 1M context window, a usage card
with the balance and the estimated spend, and an import of earlier usage
from DeepSeek's usage export. A new session in a group now shows
at the top of the group. And the relay's own Anthropic credentials
(`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`) no longer reach the agents it
starts.

### Added

- **DeepSeek is a provider of its own.** Paste a DeepSeek API key in
  Settings → Providers → DeepSeek, and New Chat offers DeepSeek with the
  models DeepSeek lists (`deepseek-flash` by default, `deepseek-v4-pro`).
  - A DeepSeek chat runs Claude Code on the relay host against DeepSeek's
    Anthropic-compatible API, so it has all four modes, tools, question
    cards, sub-agents, steering, Stop and background tasks.
  - Reasoning effort is low, high or max (high by default). The model can
    change between turns; a switch to a model without image input is
    refused once the chat holds images.
  - The context panel shows the 1M window, and the chat compacts at 400K
    unless you set another window there.
  - Commits carry `Open Agent Relay (DeepSeek Flash)` or no attribution, as
    set on the DeepSeek tab.
  - The key is stored on the relay host, is never sent to browsers, and
    reaches only DeepSeek's workers. Their Claude Code keeps its state in a
    directory of its own, without your Claude login. The tab's Advanced
    section takes another base URL (https, or http on the same machine).
  - The chat folder's settings can't route the key elsewhere. A
    `.claude/settings.json` or `.claude/settings.local.json` there that sets
    `ANTHROPIC_BASE_URL`, a key of its own or an `apiKeyHelper` took the
    DeepSeek key to that endpoint, or replaced it; the relay now pins
    DeepSeek's endpoint and key over the folder's settings, and with them
    the proxy, TLS trust, provider and credential settings, without putting
    the key on the command line, and sends nothing when Claude Code doesn't
    take them within a minute (`scripts/deepseek-cli-proof.mjs` shows it on
    the bundled Claude Code). This covers settings, not commands: hooks and
    a status line in those files still run as the relay's user, as in any
    Claude Code chat, so use DeepSeek chats only in folders you trust.
  - The agent's own commands can read the key from their environment, as
    with any key a CLI holds. The relay replaces it with `[redacted]` in
    everything a worker posts (replies, thoughts, tool activity, sub-agent
    text, questions, task output), including the first part of a key cut
    short at a text's end or before an ellipsis, the last part of one a
    text starts with, and keys changed since the relay started, before it
    stores or shows it; the DeepSeek worker does the same in its log. Task
    output the relay reads from a task's file is scrubbed by shape only
    (`sk-` keys and other long tokens), not by the saved key's exact text.
    This keeps the key out of what the relay stores and shows; it is no
    barrier against the agent, which can change the text, call the relay's
    local API without the worker header or read the relay's database.
  - The usage view has a DeepSeek card: the account balance, read with the
    saved key, and the estimated spend of DeepSeek turns on this relay, by
    model, from DeepSeek's published prices with peak and off-peak hours
    (the card names the peak hours in your browser's time zone). On Chinese
    public holidays DeepSeek charges off-peak prices all day; the estimate
    doesn't know those dates, so turns at peak hours on a holiday are
    counted at double the real price. Only WebSearch runs on DeepSeek's
    servers: its searches are counted at $0.75 / ¥5 per 1,000 requests from
    2026-10-31 16:00 UTC, on a "Search" row of their own, taken from Claude
    Code's own totals, which count the request its WebSearch tool makes.
    WebFetch reads the page on the relay host and costs only tokens, and
    DeepSeek does not bill count_tokens requests.
  - The card draws the money: a balance bar per currency, measured against
    the balance after its last top-up (kept on the relay; migration 0029
    notes when it rose), or against a starting balance set on the DeepSeek
    tab, such as the first top-up, until the next top-up replaces it (typed
    in again, the same amount too, it counts from then on); the
    daily spend of the last 30 days as columns stacked by model, with the
    day's total on hover or tap; where the money goes per model (cache hits, misses,
    output, searches) with what the cache saved; and a monthly
    budget bar when a budget is set on the DeepSeek tab, in the currency
    chosen with it (USD or CNY, named on the bar; a budget saved without one
    follows the balance's currency), amber near it and red over it, starting
    over on the 1st (UTC). No chart library; every bar has a text equivalent
    and every chart a table, in both themes. The card shows everything at
    once, figures first (the balance and the spend as label-and-value rows,
    the tables by model open, the note on the estimate last), and fits a
    phone's width.
  - A DeepSeek chat's cold start reads "Starting Claude Code for DeepSeek",
    and the `preview` tool tells the agent to bind its dev server to
    127.0.0.1 (every provider).
  - Sub-agents stay on the chat's model. Claude Code's model aliases are
    pinned to it, so a sub-agent the agent asks for as "opus" or "sonnet",
    or one without a model, runs on the chat's model, and one asked for as
    "haiku" on DeepSeek Flash; before, an alias went to DeepSeek as a Claude
    model id, which DeepSeek serves by its own mapping (a Flash chat got a
    V4 Pro sub-agent). A model switch between turns now restarts the chat's
    Claude Code, like an effort change. A sub-agent's badge names the
    DeepSeek model, and usage a Claude Code still reports under a Claude
    name is booked and priced under the DeepSeek model that served it;
    rows booked under a Claude name earlier are folded in at start-up
    (migration 0026). The folded rows are priced at one time each, the
    row's last turn, so a row that spans peak and off-peak turns is
    approximated (the token part by up to 2×).
  - **Import usage export** on the DeepSeek tab takes the two CSV files
    DeepSeek's usage page exports (amount and cost) and shows what was
    imported. The usage card then shows DeepSeek's own figures for the saved
    key on the days the export covers, by the export's days, and the
    estimate on the other days; the card says through when. Only rows in
    the card's currency are used, and the import says when they won't be.
    A re-import replaces the key's days it covers, a day with a period that
    has not ended is left out, and so are export days up to and including
    the first day of the relay's daily history.
    `npm run deepseek:import -- amount.csv cost.csv [db-path]` does the same
    from the shell. The relay's own usage logging is unchanged (migration
    0030 adds a table of its own).

### Changed

- **A new session in a group shows at the top of the group.** In a group
  you ordered by hand, a session an agent creates there, one started with
  the group chosen, or one moved in by its menu used to join at the end;
  it now comes first, right under the group's first session. The order you
  set stays, and the next drag numbers the members again from there.
- **A host's `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` no longer reach
  any worker.** A relay started with either in its environment handed it to
  every worker it started (Copilot, OpenAI, Cursor, Grok, Claude, Claude
  Cloud, DeepSeek), on every platform, and Claude Code prefers either to the
  Claude login. Now no worker gets them, and under tmux the worker's shell
  also unsets them, so they cannot come back from a tmux server that was
  already running or from your login profile. Claude chats that ran on such
  a key now run on the host's Claude login.

### Fixed

- **The Inbox opens at the top, or where you left it.** It used to open at
  the scroll height of the transcript it replaced, somewhere in the middle of
  the list. It now opens at the top the first time and afterwards where it
  was scrolled when you last left it.
- **The session header on a phone comes in two rows.** ☰, the title and the
  buttons share the first row, so the title gets the width left after the
  buttons. The "via agent" line, the watching, watched and scheduled chips
  and the folder sit side by side on a second row across the header, and a
  chip no longer breaks inside its text. The desktop header is unchanged.
- **A DeepSeek chat's failures carry DeepSeek's codes, and their buttons
  show.** A refused DeepSeek request printed as `relay.claude-api-error`,
  and a used-up balance or a refused key as `relay.claude-deepseek-balance`
  or `relay.claude-deepseek-api-key`, which the **Top up DeepSeek** and
  **DeepSeek settings** buttons never matched. They now print as
  `relay.deepseek-balance`, `relay.deepseek-api-key`,
  `relay.deepseek-api-error` and so on, without the Claude account advice.
- **A relay's Claude login token no longer reaches workers that are not
  Claude's.** On a relay started with `CLAUDE_CODE_OAUTH_TOKEN` in its
  environment, the Copilot, OpenAI, Cursor and Grok workers got the token too:
  on Windows and without tmux through the environment they inherit, and under
  tmux whenever the launch started the tmux server, which then kept it for
  every later session. Now only Claude Cloud and Claude workers get it, under
  tmux through the owner-only file. Local Claude chats on a host that runs on
  the token alone now get it under tmux as well.
- **A relay started from inside a Claude Code session no longer hands that
  session to its workers.** Its variables (`CLAUDECODE`, the session id, the
  messaging socket and token, entrypoint, `CLAUDE_PID`, `CLAUDE_EFFORT`)
  reached every worker, with and without tmux, and a DeepSeek chat's Claude
  Code took itself for a child of the host's session. The launcher now drops
  them for every provider, and the DeepSeek backend drops them again. The
  values of one launch (worker kind, model, folder) go into that session's
  command only, no longer into the environment a tmux server started by the
  relay kept for every later session. Under tmux that was not enough: a new
  tmux session starts from the tmux server's own environment, which a
  server started from inside a Claude Code session, or by an older relay,
  carried on to every worker. Every worker's command now begins by unsetting
  the host session's variables and the launch variables it sets no value
  for, so a stale model or worker kind from an earlier launch is gone too.
  The host session's variables are matched by family as well as by name
  (every `CLAUDE_CODE_SESSION_*`, `CLAUDE_CODE_*_SESSION_ID` and
  `CLAUDE_CODE_MESSAGING_*`, with the SDK host's version and app markers
  and the Bash cap a relay's Claude worker gives its CLI), so a name a
  newer Claude Code adds is dropped too; your own `CLAUDE_CODE_*` and
  `CLAUDE_AGENT_SDK_*` settings stay. A DeepSeek chat's Claude Code also no
  longer gets the relay's settings for its worker (worker kind, the relay's
  folders and tools file, `COPILOT_ALLOW_ALL`, `SESSION_ID`);
  with them the worker log file a relay started from inside a worker
  session inherited, and, by name, every secret the launch carries no value
  for (other kinds' and its own alike) that a shell may have exported into
  the tmux server's environment; the worker's own keys come from its secret
  file, read after that.
- **The DeepSeek spend no longer undercounts a Claude Code that started
  counting over, and no longer double-counts a report that fell behind.**
  The relay books what a worker's report adds to the session's last totals;
  totals below them were booked as nothing. Now the worker names its Claude
  Code process in each report (`runId`; migration 0027 keeps it with the
  checkpoint): totals below the checkpoint from the same process are a
  stale report (a retried post, or one delivered after a later one) and
  book nothing, while from another process they are a CLI counting from
  zero again on the same session id, booked in full. The web searches and
  fetches are reported as the process's running counts and booked the same
  way, so a retried post no longer counts them twice.
- **The DeepSeek spend no longer books a session's history again after a
  Claude Code died hard.** Claude Code writes its cost state at exit, so a
  resumed CLI that was killed left an older snapshot, and the next resume
  restored totals below what the relay had booked: read as a process
  counting from zero, the whole restored history was booked once more. The
  worker no longer reports what the CLI restored: it reports each process's
  own totals, counted from zero (what the session totals grow by per
  result; for the first result of a resumed process the turn's own usage,
  which leaves out what sub-agents spent in that one turn), and the relay
  books a new process in full and the increase within one. The search and
  fetch counts keep a run id of their own in the checkpoint (migration
  0028), so a report with counts only no longer moves the token totals' run
  id, and a `/clear` in the CLI, which starts a new session id, starts the
  worker's counts over with it instead of booking the old session's under
  the new one. A turn that finishes after its Claude Code died (a background
  task's continuation whose row was still registering) reports under that
  process, not under the one running by then or as a report from no
  process, and a result that arrives behind a newer one never lowers the
  worker's baseline. A late report of an earlier process after a later one
  started is booked in full, and the later process's next report is booked
  in full too: the relay cannot tell either from a new process.
- **OpenAI image models work on the SDK engine again.** A turn on
  `gpt-image-*` or `dall-e-*` went to the Copilot runtime as a chat turn
  and failed ("No available capacity was found for the model", or a request
  rejected as invalid). It now goes to the OpenAI Images API, as on the
  Extension engine, and an attached image is edited. A refused image request
  now fails its turn with `relay.image-provider-rejected` instead of staying
  in progress until the relay ran it again, and an OpenAI chat turn that
  fails on the SDK engine says OpenAI rather than Copilot.

## [0.9.16] — 2026-10-24

Highlights: agents can file the sessions they start into your session
groups, change another session's model, mode or other settings, watch other
sessions with fewer wake-ups (digests, quiet hours, exclusions), and
schedule prompts that survive a relay restart. Agents can ask you a question
without stopping their work, and the new Inbox lists every open question
from this relay and its paired relays in one place. A new switch lets the
agents of a conversation start sessions themselves.

### Added

- **Agents can put a new session into an existing session group.**
  `remote_relay` create_session takes `group` (a group id, or its name in
  any case) on this relay or a paired one, and `relay_info` lists the groups
  there. An unknown group is refused with the groups listed, and nothing is
  created. The approval card names the group, and the result carries it. A
  relay too old for this is refused before anything is created. Renaming
  and rearranging groups stays the owner's. An argument an action does not
  take is no longer dropped without a word: create_session refuses it, and
  the other actions list it in `ignored`.
- **Agents can change another session's settings.** `remote_relay`
  update_session sets a session's model, reasoning effort, relay mode,
  auto-compact window, title, group, thinking or working folder for its next
  turns, on this relay or a paired one, and answers the settings and what
  changed. An unknown model is refused with the close matches; a group name
  that does not exist makes a new group, and `none` takes the session out (a
  group you made is never removed this way: it stays, shown empty in the
  sidebar for you to rename or dissolve); a new folder
  restarts the session's CLI there and is refused while it works. Only a
  session the agent's own conversation started may be changed freely; any
  other, yours or another agent's, needs your Allow once per conversation and
  relay. A failed change still lists what it wrote. An open page shows the
  change at once.
- **"Agents in this conversation may start sessions."** A switch in the 🧠
  settings of a session an agent started lets its agents start sessions
  themselves, past the one-level rule; the limit of four at work and your
  first Allow still apply. Only you can set it: agents and paired relays are
  refused.
- **Fewer wake-ups for watching agents.** A `remote_relay` subscription takes
  `digest_minutes` (its events come as one message every N minutes),
  `quiet_hours` (a daily window in a time zone, crossing midnight and the
  clock changes included, whose events come as one message when it ends) and
  `exclude` (sessions a subscription to all leaves out). Questions and errors
  still come at once, held events survive a restart, and the hourly limit
  stays on top. A turn the watcher prompted itself and whose finished reply it
  waited for no longer wakes it a second time with turn_end.
  `list_subscriptions` shows how many events each subscription holds and when
  they are due, and the watching chip shows a small digest or quiet-hours hint.
- **Scheduled prompts that survive a restart.** `remote_relay` schedule
  queues a prompt at a time (`at`) or every N minutes (`every_minutes`, 5 to
  10080), into the agent's own conversation or, with the user's approval in
  ask and plan mode, another session on this relay. The relay keeps it in its
  database, so a nightly review or a sweep no longer has to be set up again
  after a deploy. A time missed while the relay was down fires once when it is
  back, and a repeat waits while the one before is still queued. The message
  says it is automated and approves nothing. `list_schedules` and `unschedule`
  manage them, archiving a session ends its schedules, and a conversation
  holds at most 20. The sidebar marks a scheduled session, and its header
  lists the schedules with a Cancel button each.
- **Questions that don't block, and the Inbox.** `remote_relay` ask puts a
  question for you into the agent's session (up to eight options, a
  recommendation, a folded detail, and urgency `now` for a push) and returns
  at once, so the agent goes on with what does not depend on it. Your answer
  or dismissal reaches it as a relay event, question_answered, without a
  subscription, and does not count as your message for the agents' loop
  guard. A lead can ask on behalf of another session, on this relay or a
  paired one (kept where that session lives); `list_questions` and `withdraw`
  manage them, and `read_session` lists them with their kind. The new
  **Inbox** in the sidebar, with its count, lists every pending question
  across this relay and the paired relays that answer, grouped by relay,
  with a filter for your sessions or the agents', and what you answered in
  the last day under a divider. An ask is answered there or in its session,
  also one on a paired relay; a paired relay's cards open there, and the
  pairing never carries an answer to a card. Agent text shows as plain text,
  and on a phone the Inbox is one column with full-width buttons.

### Fixed

- **The agents' loop guard no longer counts the relay's own messages as the
  user's.** A relay event, the usage-limit follow-up or the note after a
  restart reset the count of prompts an agent may send to other agents
  before the user is asked, so two agents that watched each other could go
  on without the user. Only a message the user wrote resets it now.

## [0.9.15] — 2026-10-22

Highlights: `oar setup` asks how the relay starts on Windows, at sign-in or
at boot before anyone signs in, and `oar autostart` switches between them
later. `oar uninstall` takes OAR off the machine and keeps your data unless
you ask for `--purge`. A declined administrator prompt changes nothing, boot
tasks work in profile folders with spaces or non-ASCII names, and a
hand-made task, or one only an administrator can read, is never deleted
without a copy. The package is smaller.

### Upgrade notes

- **From 0.9.14 with a hand-made autostart task:** switching to boot mode
  in 0.9.14 could delete an existing task of the same name (`oar-relay` or
  the pre-rebrand name) without a copy. 0.9.15 keeps such a task and asks
  for `--replace`, which saves a copy first.

### Added

- **`oar setup` asks how the relay starts** on Windows: at sign-in, at boot
  (before anyone signs in; one administrator prompt) or not at all, with the
  current mode as the default. `--autostart signin|boot|off` answers it
  without a question.
- **`oar autostart signin|boot|off|status`.** Switching to or from boot mode
  asks for an administrator once, only for the schtasks call; sign-in mode
  needs none. A declined prompt changes nothing. `status` lists each entry,
  whether OAR generated it, and which other OAR install a stale one starts.
  `--replace` replaces hand-made entries with generated ones, keeping a copy
  of each (`<name>.bak`: a launcher's beside it, a task's exported XML and a
  Startup entry's in the OAR folder); nothing else ever does. On Linux it is
  the systemd user service (`oar service`); elsewhere it says it is not
  supported.
- **`oar uninstall [--purge]`** stops the relay, takes out the autostart
  entries OAR generated and the Copilot extension wrapper OAR wrote for this
  install (a changed one, or one of another install, stays and is named),
  and has npm remove the package once `oar` has ended. **The data stays** (config,
  database, uploads, logs in the state root), and the command says where.
  `--purge` deletes the state root after you type `delete`; a data folder
  outside it, one in a git checkout, and `rescued-package-data` are each
  deleted only after a question of their own; a drive root, the home folder
  or a folder above it, a system folder and a folder without OAR's config or
  database in it are refused, whatever is typed. A relay that holds its lock
  without answering (bringing over a database) stops the command before it
  deletes anything. Programs that still run from the package (session
  workers) are named: npm leaves the files they hold in a hidden `.oar-*`
  folder, which the log names. A step
  that fails stops the command, which says what is done and what is left.

### Changed

- The two developer READMEs (`server/README.md` with the HTTP API, and the
  web-relay extension's) are no longer in the npm package; they are on
  [GitHub](https://github.com/oar-sh/oar).

### Fixed

- **A hand-made autostart entry is never deleted or written over.** Leaving
  boot mode deleted a boot task or launcher edited by hand, and *Off* also
  a task OAR did not make; switching to sign-in replaced an edited Startup
  entry. Only entries exactly as an OAR version generated them are changed
  now, in the web UI as in `oar autostart`: a hand-made entry that would stay
  beside the new mode, or be replaced by it, stops the switch with the same
  message. Picking *At system startup* no longer replaces a hand-edited
  launcher or a task someone else made, the pre-rebrand one included. A boot
  task is OAR's own only while it is exactly the one OAR registers: the
  account, the run level, one action, one boot trigger and its settings.
- **Boot mode switches on and off with a space, an apostrophe or non-ASCII
  characters in the profile path.** The elevated step was a script file
  passed unquoted, and read in the wrong encoding; it now travels as an
  encoded command with every path quoted. A failed switch is no longer
  reported as a declined prompt: it puts back the tasks it deleted from their
  copies and keeps the copies, and a declined one leaves no file behind.
  Windows PowerShell can report a declined prompt with an error that does not
  stop it, or with no process at all; that read as confirmed, so leaving boot
  mode deleted the launcher but kept the task, and switching it on removed
  the sign-in entry without registering the task. Both now count as declined.
  Leaving boot mode in the web UI switches the sign-in entry only after the
  prompt was confirmed. Leaving boot mode removes the task XML and the record of
  the sweep too, and the web UI names a Startup entry OAR did not make.
- **A boot task with non-ASCII characters in its paths reads right.**
  schtasks writes its XML in the console's code page, so a profile path like
  `C:\Users\Jürgen` came back garbled and OAR took its own task for a
  hand-made one: switching boot on reported a failure and deleted the new
  launcher, and *Off* refused to remove the task. Such a task is now read
  again through PowerShell in UTF-8. A task that still cannot be read is
  never taken as missing, removed, put back or someone else's, and never
  deleted without a copy: nothing is changed while it cannot be read, and
  after a confirmed prompt OAR says it could not check, and undoes nothing.
- **A boot task only an administrator can read is never deleted.** One that
  stores another account's password answers "Access is denied" to OAR; that
  read as no task, so `oar autostart boot` deleted it without a copy. Any
  failed read of a task that is there now counts as unreadable: status says
  so, and OAR changes nothing, `--replace` included.

## [0.9.14] — 2026-10-21

Highlights: a relay started by Windows autostart, or by a plain
`gh copilot`, now runs on the same data folder as `oar start`, outside the
installed package, so an update no longer takes its conversations with it;
the update copies that data before npm removes the old version, and the
relay takes it over at its next start (read the upgrade note first). A
relay never moves to another database unannounced, a lock an unclean end
left no longer blocks the next start, autostart waits for a late drive, and
Cursor conversations keep their agent across updates. An agent can ask to
be woken when the relay runs again (`relay_restarted`), its preview tool
reaches only its own conversation's previews, approval cards take a choice
instead of typed text, and a conversation whose folder is gone says so.

### Upgrade notes

- **Windows autostart users, and anyone whose relay a plain `gh copilot`
  started: save your data before this update.** Before 0.9.14, those relays
  ran on the database and uploads inside the installed package, and
  `npm i -g` deletes them with the old version. This update copies them
  first, while it installs, to `rescued-package-data/<time>/` in the OAR
  data folder (`%APPDATA%\oar\data`, `~/.oar/data`), and the relay takes
  the copy over at its next start. npm 10 and 11 run that copy (11.21 with
  a warning), and if it fails they put the old version back with its data.
  npm 12 skips it unless `@oar-sh/oar` is allowed: the install then
  succeeds and the old data is gone. With `strict-allow-scripts`, npm 11
  and 12 refuse the install and change nothing; `--ignore-scripts` skips
  the copy everywhere, and the native modules (better-sqlite3, koffi) too,
  so the relay cannot start afterwards: never update OAR with
  `--ignore-scripts`. On npm 12, update with the relay stopped:
  `npm i -g @oar-sh/oar --allow-scripts=@oar-sh/oar,better-sqlite3,koffi`.
  An `allow-scripts` entry in `.npmrc` does not help the **Update** button
  or `oar update` of 0.9.13: their own `--allow-scripts` replaces it. To be
  safe, do this update by hand:
  1. Close every `gh copilot` session (its extension starts the relay
     again), then `oar stop`, and wait until `oar status` says it is not
     running. If 0.9.13's `oar stop` does not stop a relay the
     system-startup launcher started, end the relay before installing:
     end the relay's processes in Task Manager (node.exe running OAR).
  2. Run `npm root -g` and open `<that folder>/@oar-sh/oar/server`
     (usually `%APPDATA%\npm\node_modules\@oar-sh\oar\server`). Copy
     **both** the `data` and the `uploads` folders, with every file in
     them, to a safe place.
  3. `npm i -g @oar-sh/oar --allow-scripts=@oar-sh/oar,better-sqlite3,koffi`.
  4. Before starting the relay, copy both folders back into the same
     `server` folder.
  5. `oar start`. In `relay-console.log` in the OAR `logs` folder, look
     for `[data] Brought over the database …`: your conversations should
     be back. A database that was already in the OAR data folder is kept
     in `backups/<time>/` beside it. The folder brought over keeps its
     database as `copilot.db.adopted-<time>`; the others looked at keep
     theirs as `copilot.db.older-<time>` (if a rescue copy was used, the
     package's own database ends up `.older-`).
  6. If the relay stops with `[data] Not starting: each database has
     changes newer than the other's`, both hold work; the error line names
     both folders, and one may be under
     `rescued-package-data/<time>/data`. Pick the one to keep, and move
     the other one's `copilot.db`, `copilot.db-wal` and `copilot.db-shm`
     into a folder of your own (do not delete them). Then `oar start`
     again.
  7. If you already updated without saving and nothing was copied, the
     database from the package can't be recovered by OAR.
- The npm package guard allows 8 MiB unpacked and 530 entries (was 7.75
  MiB and 520); the take-over of earlier databases, the install-time copy
  and the lock checks grew the package to about 7.75 MiB and 521 entries.

### Added

- **Woken when the relay runs again** (`relay_restarted`, opt-in per
  conversation). A conversation that queued a relay restart, or watched
  sessions, slept after the restart until someone wrote, because the timers
  its CLI had scheduled might not survive it. An agent can now subscribe to
  `relay_restarted` through `remote_relay` (no sessions needed, no approval
  card, this relay only); after each start it gets one relay event with when
  the relay came back and how it stopped (who requested the restart, when
  and why, or that it did not record how it stopped). Never part of the
  default events. A restart requested while a turn it woke still runs does
  not wake that conversation (a one-shot subscription held back so ends),
  archived and deleted conversations are not woken, and each start is told
  once.

### Changed

- **Help texts and CLI messages say what the relay does.** **Accept prompts
  from other relays' agents** lists everything it refuses when off, watching
  sessions included; **Show Suspend host action** says it is a switch of this
  browser and suspend works on Windows relays only; the Cursor session token
  names the real usage bars; the Copilot engine applies whenever a
  conversation's worker starts. `oar` points to **Settings → General →
  Autostart (Windows)**, says the service starts again at boot with
  lingering, sends a failed start or restart through the service to
  `journalctl --user -u oar` instead of `server-err.log`, words a busy port
  one way, and says an already running relay keeps its version and settings
  until `oar restart`.
- **Agent guidance.** The ask_user example in the Copilot engines' relay
  guidance is a real question instead of quiz placeholders, the guidance and
  the Cursor and Copilot ask_user descriptions give the choice counts the
  relay accepts (it keeps the first 8), the remote relay section names every
  subscription action and `usage`, and the restart note says a queued
  restart waits for every running turn and holds new messages.
- **Docs brought in line with the code**: the paired-relay switch, watch
  approvals per relay, no push for agent-started turns, provider rebinding of
  unstarted chats, OpenAI key removal, `oar stop`/`oar restart` under the
  systemd service (they end running turns and workers), Claude turns on the
  bundled Claude Code, the config keys and environment variables, which
  variables reach workers started under tmux, the worker supervisor and the
  database migrations.
- **Uploads follow the config's `dataDir`.** It moved the database but
  left uploads in `server/uploads` unless `COPILOT_WEB_RELAY_DATA_DIR` was
  set; they now go to `<dataDir>/uploads` as well. Uploads earlier versions
  left in `server/uploads`, or that a state migration copied into the state
  root's `uploads/`, are still read from there in place: every attachment
  opens after the update, and nothing in those folders is moved or deleted.
- `@anthropic-ai/claude-agent-sdk` 0.3.304 (was 0.3.292; bundled Claude Code
  2.1.304). Claude now forks sub-agents that inherit the conversation
  (`subagent_type: "fork"`) by default. With thinking turned off, a model that
  cannot run without thinking now uses adaptive thinking. A full disk during a
  login refresh is reported as a failed request instead of a sign-in error.
  Fixes include an approved tool call that could run twice on resume, model
  switches and interrupts waiting behind a context-usage check, and
  `hook_progress` messages piling up in memory.
- `@cursor/sdk` 1.0.38 (was 1.0.36), which uses the relay's own `zod`
  instead of carrying a copy of zod 3.
- `@github/copilot-sdk` 1.0.23 (was 1.0.17; bundled Copilot CLI 1.0.100).
  The Copilot workers and the web-relay extension are unchanged: under the
  Copilot CLI both run the SDK that comes with the installed CLI. **About
  OAR** shows the new version.

### Fixed

- **Windows autostart starts the relay on the same data as `oar start`.**
  The sign-in entry and the system-startup launcher set only the config
  file, so a relay they started kept its database, uploads and log inside
  the installed package: other conversations and settings than with
  `oar start`, and gone with the next update. Both now also set the data
  and log folders `oar start` uses (`%APPDATA%\oar\data` and
  `%APPDATA%\oar\logs` on a global install). Once it runs, the relay brings
  an entry or launcher that an earlier version (0.9.0 on) generated for
  this install and its config up to date, the pre-rebrand
  `copilot-remote-web-relay.cmd` under its own name, so the first start
  after the update (by `oar start`, `oar update` or the autostart itself)
  repairs it. An entry edited by hand, one that points at another config
  file, and one of a relay started on data folders of its own are left
  alone: switch autostart off and on in Settings to replace those. Rewriting
  a launcher while the relay it started still runs is safe: its cmd window
  ends with the relay instead of starting it a second time. The launchers
  now switch cmd to UTF-8, so a user folder with non-ASCII characters in its
  name no longer garbles the paths in them. Conversations a relay started
  by autostart kept inside the package folder are not carried over.
- **A relay never moves to another database unannounced.** Before its own
  database opens, a global install's relay pinned to the OAR data folder
  looks once at each database it may have run on until now (the one inside
  the package, the install-time copies of it): a newer one is copied in
  after a `quick_check` of the copy, with the uploads and Cursor agent
  stores (never over a file there), the older one in place is kept in
  `backups/<time>/`, and one line says so. Each one looked at is renamed
  in place to `copilot.db.adopted-<time>` or `copilot.db.older-<time>`,
  never deleted. When neither is clearly newer, or a relay may still run
  on the other, the relay stops with one line naming both and exit code
  78, which its supervisors, and a systemd unit written by this version's
  `oar service install`, do not retry. The swap survives a kill. A global
  install always runs on the state root's data folder, however it is
  started; a `dataDir` in config.json that an earlier autostart relay used
  is copied from once and left exactly as it is. A git checkout and a
  relay on another state root are left alone. A first start that finds an earlier launcher
  but no database of it says the update may have removed it. A large
  database takes minutes: the relay logs its size at the start, progress
  at least once a minute and each step's time at the end, and `oar start`
  meanwhile says it is still bringing it over. A second `oar start` then
  no longer removes the relay's lock and starts a second relay.
- **A relay lock an unclean end left no longer blocks the next start.** A
  lock from before the last boot, or whose pid now belongs to a process
  started after it, is stale; a lock still held stops the start with one
  line naming it and exit code 78. A lock is never seen half written, and
  one that cannot be read is read again and held unless its time is more
  than 10 s off (an empty one a power loss left). Two starts recovering
  the same stale lock no longer both run.
- **A `TEMP` or `TMP` set with quotes, or naming a missing folder, is fixed
  for the relay** on Windows (quotes off, else the user's temp folder).
- **The relay a plain `gh copilot` starts keeps its data outside the
  package.** After `oar copilot` installed the Copilot CLI extension for
  every folder, a plain `gh copilot` ran its relay on `server/data` and
  `server/config.json` inside the installed package, on every platform. A
  global install's extension now starts it on the OAR state root's
  config, data and logs, as `oar start` does, and copies a config the
  package held there once. The database from the package is saved only
  where the install-time copy ran (see the upgrade note).
- **Windows autostart waits for a late drive.** Both the sign-in entry and
  the system-startup launcher now wait up to 5 minutes in all for the
  `%TEMP%` folder and the drive of the data folder (a RAM disk or a drive a
  startup script mounts later), where the system-startup launcher waited
  2 minutes for `%TEMP%` only and the sign-in entry not at all. A wait that
  runs out writes one line naming what is still missing, then starts the
  relay anyway: `oar-web-relay-launcher.log` beside the system-startup
  launcher, `oar-web-relay.log` in the OAR folder (`%APPDATA%\oar`) for the
  sign-in entry. A data folder on a network share is not waited for. The
  first start after the update brings a generated entry or launcher up to
  date without an admin confirmation; edited ones stay as they are. A relay
  whose data or upload folder cannot be created (its drive still missing, a
  file in its place) now stops with one line naming the folder and exit
  code 78 instead of an error trace. A `TEMP`
  set with quotes (`"D:\My Temp"`) no longer stops the system-startup
  launcher before it starts the relay.
- **Cursor conversations keep their agent across updates.** The Cursor
  worker kept its per-conversation agent stores in
  `server/data/cursor-agents` inside the installed package, so an update
  deleted them and a Cursor conversation went on with a new agent that knew
  nothing of the earlier turns. The stores now live in `cursor-agents` in
  the relay's data folder (`~/.oar/data` on a global install, unchanged
  `server/data` in a checkout); `CURSOR_AGENT_STORE_DIR` still overrides
  it. The copies the state migration made there are read again, as they
  were at the migration. A conversation with a store in both places uses
  the one changed last, and one with a store only at the old place keeps
  using it there; nothing is moved or deleted.
- **`oar setup --migrate-from` works after the installer has run.** The
  state migration wrote its marker even when it found nothing to bring
  over, and every later `--migrate-from <dir>` then did nothing without a
  word. The marker is now written only after a real copy, and a folder
  named with `--migrate-from` is always migrated, with a line saying what
  was copied or why nothing was. It still never overwrites: a `config.json`
  already in the state root is kept; the empty database the installer's
  relay created is moved into `backups/` (the relay has to be stopped
  first, `oar stop`), and a database with conversations makes it refuse
  with what to do instead.
  The same folder again only says it is already migrated, and a refused
  `oar copilot --migrate-from` warns and starts the session anyway. While
  the migration copies a database it holds the relay's lock, so no relay
  starts on it in between. Migrated uploads now land in `data/uploads`,
  where a global install's relay reads them (they went to an `uploads`
  folder nothing read); uploads an earlier migration left in
  `~/.oar/uploads` are merged into `data/uploads` at the next relay start
  (nothing is overwritten or deleted). A migration that fails its check
  removes only what it copied, no longer the whole state folder, and never
  a link or file that was there before; a database it moved aside and
  cannot put back stays in `backups/`. Symlinked folders in the checkout
  are copied as real folders.
- **An agent's preview tool reaches only its own conversation's previews.**
  The tool's `list` showed every live preview of the relay with its token,
  the only credential of a preview, and `close` closed any of them. `list`
  now shows the calling conversation's previews, and `close` of another
  conversation's preview is refused with a message saying so. Copilot and
  Grok sessions that use the HTTP API are taught the calls with their
  conversation written in. The relay enforces this for every preview
  request that names a conversation (the `conversationId` query or the
  worker's conversation header); the web UI's Settings › Previews and
  `/preview list` still show and close every preview. Agents present the
  same relay token as the owner, so an agent that calls the API by hand
  without naming a conversation still sees them all; see
  docs/preview-servers.md.
- **A conversation whose working directory is gone says so.** A Claude turn
  in a folder that had been deleted or renamed failed with "native binary …
  exists but failed to launch", blaming the system's libc; a Grok turn said
  the Grok CLI was not installed, a Copilot (SDK engine) turn showed the
  spawn's `ENOENT`. Claude, Copilot, Cursor and Grok workers now check the
  folder before they start their CLI or agent in it, and the turn fails with
  the folder's path and what to do: restore it, or choose another one with
  **⋯ → Change CWD**, then send the message again. A worker that cannot be
  started at all for that reason (a launch without tmux, as on Windows)
  names the folder in its launch note instead of a missing `node` or
  `cmd.exe`.
- **Answering a question no longer gets a long turn requeued by Max turn
  duration.** Answering one of a turn's questions restarts the max turn
  duration's clock, but only when the relay picked the turns to requeue; the
  requeue itself still counted from the turn's start and took every turn
  past it whenever another turn was due. Such a turn was sent again
  mid-answer, without the retry limit and without the page hearing of it.
  The relay now requeues exactly the turns it picked, by the same rule. The
  settings help and the docs now say where the limit counts from, and that
  Grok also enforces it itself, counted from the start of the prompt and
  without pausing for a remote relay approval card.
- **A resumed sub-agent shows its record and is listed while it runs.** When
  a Claude session sent a finished background agent a new message, the task
  panel showed it running, but opening it said "This agent's record could
  not be loaded", and the session's task list (`read_session`,
  `list_sessions`) did not list it at all: the relay took it for the
  agent's first run, which had ended. The resumed agent now
  opens its own record, which goes on where the first run ended (a note
  marks where it resumed) and reads running again until it ends; it is a
  running task of the session again, with a start and an end of its own.
- **Approval cards take a choice, not typed text, and every one reads it the
  same way.** OAR's own Allow / Deny cards (agent sessions, watching
  sessions, write actions in the ask and plan modes) and Claude Cloud's
  permission cards showed a reply box, and whatever was typed there ("yes",
  "ok", "allow it") counted as a denial; Claude Cloud even denied a typed
  "allow". These cards have no reply box now, the relay refuses typed text
  for any card that does not take it (the card stays open), and a choice
  counts however it is typed. A card created through the API with choices
  and no `allowFreeform` is such a card too (the flag defaults to `false`
  when choices are given). Copilot's permission card keeps its reply box,
  and now says that a typed reply refuses and tells Copilot why. A card's
  header (**Agent sessions**, **Relay events**, **Remote relay**, Claude's
  question headers) is shown above the question, and a question's push
  notification names the provider that asks instead of always saying
  "Copilot needs your input".
- **Reasoning effort reaches every Cursor model that takes one.** Cursor
  models whose effort parameter is named `reasoning_effort` (Claude Haiku 5.5,
  Claude Sonnet 5.5, Grok 4.7, Gemini 4 Argon, Gemini 3.8 Flash, Muse Wonder
  1.0) offered only None in the composer and could not be sent an effort.
  They now list their tiers once the Cursor models are discovered again
  (**Refresh** in **Select Models**, or saving the Cursor key), and the
  chosen effort is sent with the turn.

## [0.9.13] — 2026-10-20

Highlights: a queued relay restart now shows every page what it waits for,
which messages it holds and which background tasks keep running, and after a
time you set it asks instead of waiting forever; it never restarts by itself
while turns run, and can tell the sessions a restart cut off to carry on
(opt-in). The task console survives a relay restart, marks where a `| tail`
holds output back, keeps the task's row in view, and counts a test run over
its whole log. A message
sent without a model keeps the conversation's model, effort and mode,
`remote_relay` refuses a model the provider does not list, watching agents
are no longer woken by every finished shell command, workers reconnect after
a hung restart, and the unit suite passes on Windows again.

### Upgrade notes

- Migration 0018 (the table `background_task_rows`) runs by itself on the
  first start. Rows the runtime before this update held in memory are lost
  one last time at the restart into it. The Node.js requirement is unchanged
  (22.13 or newer).
- New settings in **Settings › General**: **Ask after a queued relay restart
  has waited** (30 minutes by default) and **After a relay restart, tell
  interrupted sessions to carry on** (off by default); a new push event,
  **Queued relay restart waited its maximum time** (Settings › Notifications),
  is on by default.
- **Watching agents:** a subscription that named no events now leaves out
  successful shell commands (sub-agent ends and failures still wake it); one
  that named its events keeps them. Name `task_finished` to get every task end.
- **Scripts that post `/api/message` without a model** to an existing
  conversation now get the conversation's own model, effort and mode, or a
  `409 CONVERSATION_MODEL_UNAVAILABLE` when that model left the catalog,
  instead of the relay's first model.
- The npm package guard allows 7.75 MiB unpacked and 520 entries (was 7.5
  MiB and 510); the restart queue, the stored task rows and the restart note
  grew the server and the app to about 7.57 MiB and 514 entries.

### Added

- **After a relay restart, tell interrupted sessions to carry on** (Settings
  › General, off by default, a setting of the relay). A turn a restart cut
  off for good (the agent had already taken the message, so it cannot run
  again) used to stop without the agent ever hearing of it. With the setting
  on, its session gets one compact **relay** note once the relay is back:
  when the relay restarted, and to check what it was doing and carry on.
  The user's message is never sent again, and nothing goes to idle sessions,
  to turns the relay requeues (they run again by themselves), to archived
  conversations or while a usage-limit pause holds the session; a message
  queued meanwhile goes first.
- **The task console marks where a `| tail` holds the output back.** A
  command piped into `tail` (`npm test 2>&1 | tail -40`) writes nothing
  until it ends, so its console looked stuck. When the task's command line
  shows such a pipe (`tail -f` and `head` pass lines on and are left
  alone), the console marks where the output stops, with a hint to log to a
  file instead, until more output comes or the task ends; the row's quiet
  hint says the same on hover. The Claude, Copilot and Grok workers now report a
  shell task's command line on its row (scrubbed of credentials by the relay
  and cut at 2,000 characters; `read_session` passes it on).
- **Load earlier in the console's header.** It sat only above the first
  line, out of reach while following the end of a long log; the header now
  has it too whenever there is earlier output.

- **A queued relay restart shows what it waits for, and asks instead of
  waiting forever.** **🌄 Restart web relay** first lists the sessions with
  a running turn it would wait for, the messages it would hold, and the
  sessions with background tasks (commands, monitors, sub-agents), each with
  whether it keeps running; **Restart when idle** queues the restart,
  **Restart now** does not wait. While a restart is queued every page shows a
  banner: *Relay restart queued — waiting for N sessions*, the sessions as
  links, how long it has waited, that new messages are held until then, the
  background tasks, and **Restart now** (it asks first and names the
  sessions it does not wait for) and **Cancel restart**. A new setting,
  **Ask after a queued relay restart has waited** (Settings › General,
  30 minutes by default, 5 minutes to 4 hours or no limit), bounds the wait:
  after it the banner asks *restart now, keep waiting or cancel?* and a push
  notification (a new event, on by default) asks the same. It never
  restarts while the turns run, and still restarts as soon as they end;
  **Keep waiting** waits another period.
  `POST /api/relay/shutdown` answers with the same picture (`waitingFor`,
  `held`, `backgroundTasks` with `survives`), so an agent that requests a
  restart can tell the user, and takes `immediate: true`; `GET
  /api/relay/shutdown` and `POST /api/relay/shutdown/keep-waiting` are new.

### Changed

- **The open console leaves the task's row in view.** On a screen wider
  than a phone the console now ends above the task's row in the composer
  panel, so the row's ✓/✘ chip, clock and **Stop** stay visible and live
  beside it; on a phone it stays full-screen, with the same chip in its
  header.
- **One wording for a task without output.** The row's hover title said
  "output not available for this provider" and the console "Output is not
  available for this provider."; both now use the sentence, from the same
  text the relay answers with.
- **A watching agent is no longer woken for every shell command that ended
  well.** A relay event subscription that names no `events` now gets
  `subagent_finished` instead of `task_finished`: a background sub-agent that
  finished still wakes the watcher, and so does any task that failed or
  exited non-zero (`task_failed`), but a shell command that ended well does
  not. A busy worker ends one every minute or so, and each was a turn of the
  watcher on its whole context (35 during one 20-minute wait were seen).
  Name `task_finished` in `events` to get every task end, as before.
  Existing subscriptions that named no events switch to the new default by
  themselves; those that named their events keep them. A paired relay on an
  older OAR applies its own default and refuses `subagent_finished` by name.

### Fixed

- **A message sent without a model keeps the conversation's model and
  effort.** A message to an existing Copilot conversation that named no model
  (sent by a script or an agent, not by the composer) ran on the first model
  of the catalog with effort `none`, which some models refuse, and then saved
  that model and effort as the conversation's own, so the composer showed
  them from then on. Such a message now runs on the conversation's model and
  effort, and saves nothing it did not name. If the conversation's model has
  left the catalog, the send is refused with a message saying so instead of
  switching to another model. OpenAI, Claude, Cursor and Grok conversations
  keep their effort the same way, and so does the follow-up of a plan
  board's action. A message that names no mode runs in the conversation's
  mode instead of agent mode, and no longer switches a plan-mode
  conversation to agent. A message whose turn failed can be sent again at
  once: it no longer counts as a duplicate of itself.
- **Test counts of a long run no longer drop out.** The relay counted a
  test run from the last 64 KB of its output only, so a live run that wrote
  more lost its runner's first line: the chip disappeared or undercounted.
  A run still going is now counted over its whole log, read on as it grows
  (and read again in bounded steps after a relay restart); the closing
  summary still decides once it is there.
- **Credentials in background-task rows are blanked.** A task's
  description, summary and last tool call went to the pages, `read_session`
  and the stored console rows as the worker sent them, and a Grok terminal's
  (or a Copilot shell's) description is its command line. The relay now
  scrubs them like the console output. The scrubber also catches `curl -u
  name:password` (also attached), `--password`/`--token`/`--secret`
  values, `mysql -p…`, `docker login -p`, `sshpass -p`, `redis-cli -a`,
  `aws_secret_access_key` in a file or `aws configure set`, Slack webhook
  paths, `?key=`/`&sig=`/`&token=` query values and an `Authorization`
  header in any case and with any scheme word, and leaves a reference such
  as `$(cat ~/.token)` or `$API_TOKEN` alone.
- **Inverse text in the task console.** vitest's RUN, PASS and FAIL badges
  (SGR 7) showed as plain words; inverse text now swaps its colours, so
  they show filled.
- **The task console survives a relay restart.** Its rows lived in the
  relay's memory: after a restart a running command came back to the panel
  once its worker reported, but the dimmed rows of commands that had
  finished within the hour were gone, and a console open at the time said
  the output was no longer available. The rows are now kept in the database
  (migration 0018): finished rows come back with their ✓ or ✘ for the rest
  of their hour, and a running command's console reads its output at once.
  Such a command is shown as running again only when its worker says so
  (until then its console says it waits for the worker, without **Stop**);
  one whose worker did not survive the restart is marked finished with an
  unknown result (a neutral ? instead of ✓ or ✘) after about a minute and a
  half, its output still readable.
- **A scroll right after older messages load is no longer undone.** The page
  put the reader back where they were when the older page arrived, a frame
  later: scrolling in that frame (up again after the jump-to-bottom button,
  for instance) was reverted, and could leave you at the end, following new
  rows you meant to read later.
- **The jump-to-bottom badge counts a message that arrives just as you scroll
  up.** One that landed before the page had noted the scroll, a frame and on
  a busy page up to a tenth of a second, was taken as already seen.
- **The background-task panel no longer shrinks back for a moment.** While
  the agent works the page re-reads the conversation, and an answer read
  before the panel grew put the smaller set of tasks back until the next
  read. The panel jumped, and a reader following the newest messages could be
  left above them.
- **A worker reconnects after a relay restart even when its connect hangs.**
  A worker's link to the relay was retried only once the socket reported an
  error or a close. A connect that never finished, a socket the relay
  accepted but never greeted, or a close that never completed while the
  relay hung in its shutdown left the worker without a connection and
  without a next attempt, and messages to its session stayed queued; the
  relay's replacement of such a worker does not step in while the session
  is working. The link now gives up a socket that has not completed its
  handshake within 15 seconds, does not wait for a close after the relay
  says it is shutting down, and retries a socket that fails to construct.
  There is always exactly one next attempt, with the usual backoff of up to
  8 seconds, which now starts over only after a completed handshake. Failed
  attempts log one line each in the worker log, at most one a minute after
  the first three.
- **`remote_relay` refuses a model the provider does not list.**
  `create_session` passed any model id on, so a Copilot id written with a
  hyphen ("gpt-5-4" for "gpt-5.4") created a session on another model, which
  every later `send` with that id failed to reach. A model in
  `create_session` or `send` is now checked against the list New Chat offers
  for the provider on the target relay, before any approval card: an unknown
  one is refused with the close matches and the valid ids ("Unknown model
  'gpt-5-4' for Copilot on relay …; did you mean 'gpt-5.4'?"), and nothing is created
  or sent. Claude also takes `opus`, `sonnet` and `haiku` (the newest listed
  model of that name), and a Copilot id with its effort (`gpt-5.4-high`) runs
  as that model with that effort. When the relay has no list for the provider yet, the
  model goes on unchecked and the answer says so. A relay also refuses an
  unknown Copilot model when another relay's agent starts a session on it.
- **A preview's websocket is dropped when the browser hangs up before the dev
  server answers.** A browser that closed its connection with a plain FIN
  while the upgrade was still waiting on the dev server left both sides
  open, even when a reset followed: the request
  to the dev server stayed pending, and the preview lane could not stop
  until the dev server answered. Both sides are now dropped, and stopping
  the lane also drops upgrades still waiting on the dev server.
- **The unit test suite passes and finishes on Windows again.** A preview
  test waited forever for a websocket hang-up (fixed in the product, above),
  and several tests expected bare program names or Unix paths where Windows
  resolves the full path of its own tools; two unlocks recorded in the same
  millisecond are now listed in the order they were recorded.

## [0.9.12] — 2026-10-18

Highlights: a background command or monitor in the task panel opens a
console with its output, live, in colour and with secrets blanked, paging
back through the whole log and with its own **Stop**. Task rows say when a
task has gone quiet ("no output for 12 min", amber after a time you set in
Settings) and show a **✓ 412 ✘ 2** chip when the output is a test run;
sub-agent rows count their steps, and agents read a task's output on a
paired relay with `remote_relay` `read_task_output`. Long conversations open
and page back fast, and switching away and back, or reloading, returns to
the message you were reading, older pages included; new messages wait below
a place far up the history instead of skipping the ones in between.

### Upgrade notes

- Migration 0017 (two indexes for the history of long conversations) runs by
  itself on the first start. The Node.js requirement is unchanged (22.13 or
  newer), and no setting or config key needs changing.
- Two new settings in **Settings › General**: **Mark a background task as
  quiet after** (10 minutes by default, for the relay) and **Messages kept
  per conversation for switching back** (200 by default, per browser).
- **Claude background commands may run for 2 hours** before Claude Code
  stops them, and up to 8 hours when Claude asks; **Settings › Providers ›
  Claude** sets the limit. OAR now sets `BASH_DEFAULT_TIMEOUT_MS`, `BASH_MAX_TIMEOUT_MS` and
  `CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS` for the Claude sessions it starts,
  so values of these in the relay's environment no longer apply. Commands
  that start with `sleep`, and sub-agents' commands, are not moved to the
  background after 2 minutes and may block a turn up to the limit.

### Added

- **Click a background command to watch its output.** A backgrounded shell
  command or monitor in the composer's task panel opens a console: the last
  2,000 lines, following live, with **Load earlier** paging back through the
  whole log (about 5 MB at most). Progress-bar redraws collapse to their last
  state, repeated lines fold into one with ×N, colours are kept and other
  control codes dropped, secrets are blanked, and the console has its own
  **Stop**. A finished command keeps a dimmed ✓/✘ row for an hour so a failed
  run can still be read. Claude reads the file its CLI writes for the command,
  Copilot a detached shell's log or an attached shell's recent output, and
  Grok now lists its terminals as tasks. A session started before this
  release names no output file; its console says so and that a restart of
  the session helps.
- **Task rows say when a task has gone quiet** ("no output for 12 min", amber
  after **Settings › General › Mark a background task as quiet after**, 10
  minutes by default) and show a **✓ 412 ✘ 2** chip when the output is a
  vitest, Playwright, node:test, jest, pytest or turbo run (also through
  pnpm); the console header's chip jumps to the first failure, and a run
  that ends shows its final counts within a moment.
- **Sub-agent rows in the task panel show their step count** ("22 steps"), as
  the rows in the reply already did.
- **Settings › Providers › Claude › Claude background command limit** (30
  minutes to 8 hours, 2 hours by default) sets how long a command Claude runs
  in the background may take before Claude Code stops it, when Claude gives it
  no timeout of its own; Claude may still ask for up to 8 hours for one
  command. A foreground command moves to the background after 2 minutes, so
  the turn goes on while it runs. Claude is also told to write the output of
  long runs to a log file instead of piping it into `tail`, and to start runs
  that must survive a session restart with `nohup`. A change applies to Claude
  sessions started afterwards; Claude Cloud is not affected.
- **`remote_relay` action `read_task_output`** gives agents the same tail,
  quiet time and counts of a task on a relay they may read; `read_session`
  lists the task ids with that health.

### Changed

- **Long conversations open and scroll back fast.** A history page used to
  load and prepare every message of the conversation, so a chat with a few
  thousand messages took about two seconds per page and per live refresh. The
  relay now reads only the requested page from the database (migration 0017
  adds the indexes for it), so a page loads in well under a tenth of a second
  however long the conversation is.
- Switching back to a conversation already viewed in this tab draws it at
  once from what the page kept of it; the relay's fresh answer is merged into
  it when it arrives.
- **Settings › General › Messages kept per conversation for switching back**
  (200 by default, 100 to 1,000 or no limit, saved in this browser) sets how
  many loaded messages each of the last eight conversations keeps.
- **The conversation list shows activity by the title's colour.** The three
  animated dots after a working session's title are gone: a ready session
  that runs a turn or background work keeps the bright green title, an idle
  one turns a darker green (a muted green in the light theme), and the chat
  header follows the same rule. Question, error, offline and archived titles
  keep their colours.
- The npm package guard allows 7.5 MiB unpacked and 510 entries (was 7.25
  MiB and 490); the task console, the transcript's handling of new
  messages below a place far up the history, the Copilot task report and the
  Claude background command limit grew the server and the app to about 7.37
  MiB and 505 entries.

### Fixed

- **Copilot background tasks report how they ended.** Finished shells and
  sub-agents of Copilot's SDK engine showed the status *unknown* and no exit
  code, in the task data agents read and wherever the end is shown. The
  worker now reports completed, failed or cancelled, a shell's exit code, and
  a sub-agent's result (or its error) as its summary; a passing status line
  such as *Thinking…* is no longer kept as the final summary.
- **Cancel on a usage-limit pause removes the relay's held follow-up from the
  open conversation at once.** The *Automatic message from OAR* row was
  deleted on the relay but stayed on the page, and in what the page kept for
  switching back, until a reload. A row deleted while you were elsewhere
  leaves too, also when it was the conversation's newest.

- **Switching away from a long conversation and back keeps your place.** After
  loading older messages and scrolling back into them, a switch to another
  conversation and back lost the reading position: with more than 100 messages
  loaded the oldest were dropped, and messages written meanwhile moved the view
  by as many rows. The page now remembers the message you were reading and
  keeps the loaded messages, so you come back to the same message at the same
  place, older pages included; after a reload it opens at that message too.
- **New messages no longer skip the ones in between while you read far up.**
  Opened at a pin, a search result or the place you were reading after a
  reload, a conversation shows the messages around it. A message or reply that
  arrived then was put right under them, and the messages between were never
  loaded when you scrolled down, only the jump-to-bottom button brought them.
  Now new messages wait: the button counts them, and scrolling down loads
  every message in between, in order, before them. A reply still being
  written shows once you are there. A message you send from there takes you
  to the end, where it, its reply and everything in between show.
- **Images that load late no longer push the message you are reading down.**
  In a browser without scroll anchoring (Safari, for one), pictures above
  your place that arrived after a switch back, a reload or an older page moved
  the text by their height. The transcript now holds your place while they
  load, and lets go as soon as you scroll.

## [0.9.11] — 2026-10-17

Highlights: sessions an agent starts now sit in a group under the session
that started it, with a pill that sums up what runs and what waits for you,
and rows drag into, out of and within a group. Settings › Sharing lists every
shared link with Copy, Renew and Stop and an access log of each open (the IP
address optional), shared views hide the host's paths in one of three modes,
**Preview as shared** shows what a viewer gets, and a 🙈 list gathers the
messages hidden from viewers. The relay is harder to reach from outside: ten
wrong tokens lock an address out for a minute, the live channel accepts only
the relay's own origin, forwarded headers count only from a trusted proxy, and
`?token=` signs in the page only. Day/Night is back in the ⋯ menu, next to the
new **About OAR**.

### Upgrade notes

- **Behind a reverse proxy on another host or origin, set `trustProxy` and
  `allowedOrigins`.** This is the first release that checks the origin of the
  live Socket.IO channel and that reads the client address, host and scheme
  from `X-Forwarded-*` headers only when the proxy is trusted. A proxy on the
  relay host itself is trusted already (`trustProxy` defaults to
  `"loopback"`). For one on another machine, or one that rewrites the `Host`
  header, add to the config file (`~/.oar/config.json`, or `server/config.json`
  in a git checkout) and restart the relay:

  ```json
  "trustProxy": "192.0.2.10",
  "allowedOrigins": ["https://relay.example.com"]
  ```

  `trustProxy` takes what Express's `trust proxy` takes: the proxy's address,
  a subnet such as `"10.0.0.0/8"`, or a hop count such as `1`.
  `allowedOrigins` lists the public origins exactly as the browser shows them
  (scheme, host, a port other than the default). Without them, the page loads
  but its live connection is refused (the relay logs `Refused a handshake from
  origin …`), and every client shares the proxy's address, so one client's
  ten wrong tokens lock the rest out for a minute.
- **Ten wrong tokens from one address within a minute answer `429`** with
  `Retry-After` until the minute is over. Requests from the relay host itself
  that no proxy forwarded are never counted.
- **`?token=` works on the page address only.** Scripts that fetch API, file
  or asset URLs with `?token=` must send `Authorization: Bearer <token>`
  instead (or the cookie); a Socket.IO client passes it as `auth.token` (or
  the cookie), not in the query.
- **Restart web relay, cancelling a queued restart and Empty queue need only
  the token**, from any signed-in device. The session-worker socket and the
  image-operation run answer only requests from the relay host that no tunnel
  or proxy forwarded.
- Four database migrations (0013 previews, 0014 session groups, 0015 the place
  in a group, 0016 the share access log) run by themselves on the first
  start. The Node.js requirement is unchanged (22.13 or newer).

### Added

- **Session groups in the sidebar.** A session that an agent starts with the
  `remote_relay` tool now sits under the session that started it. The head
  row carries a fold button and a pill that sums up the members ("3 · 1 waiting
  for you, 2 running"); the members are indented under it, folded away once
  everything in the group has finished unless you fold or unfold it yourself.
  A question or approval waiting in a folded member shows on the head row,
  and a tap on it opens that member. A member's activity lifts the whole
  group to the top of the list. The head row's menu archives the whole group
  (members still working are kept and named) and stops everything running in
  it, and dissolves it; any row's menu adds a conversation to a group,
  moves it, or takes it out, and groups can be named by hand. The `remote_relay` tool's
  `list_sessions` and `read_session` show the group a session is in (agents
  only read it). Migration 0014 adds the `conversation_groups` table and the
  `group_id` column; nothing is backfilled.
- **Drag and drop for session groups.** Drag a session into a group, out of
  it, or to another place inside it; the order you set stays, and later
  arrivals join at the end. Drop one loose session onto the middle of another
  and the two make a new group. On a phone a long press lifts the row and a
  move drags it; with the keyboard, a member's menu has "Move up" and "Move
  down". Migration 0015 adds the `group_position` column. Rolling back needs
  no data change: older releases ignore the column, and a stale place they
  leave behind is cleared when this release starts again.
- **A 🙈 list of the messages hidden from shared viewers.** Next to 📍, a 🙈
  button with a count appears while the open conversation hides messages
  from its shared link (never in the shared view itself). It opens a list
  like the pinned one: each row jumps to its message, also one far up in the
  history, and has Unhide; "Unhide all" asks first and leaves only a message
  whose turn is still running hidden, naming it. The count and the list cover
  messages outside the loaded page, and other open tabs and devices follow a
  change without a reload.
- **Manage your shared links in Settings › Sharing.** Every shared
  conversation is listed with when it was shared and last opened, how often
  and by how many viewers. **Copy link** copies it, **Renew link** gives the
  conversation a new link (the old one stops working at once), and **Stop
  sharing** ends it; the `⋯` menu has **Stop sharing** too while the open
  conversation is shared, and asks first. Each row unfolds into an access
  log: one entry per open of the page (not per refresh) with time, IP
  address, country and browser. The log carries over to a renewed link and
  is deleted when you stop sharing or delete the conversation. Switch off
  **Store viewer IP addresses** to log new opens without the address (the
  status log of shared reads follows it); switching it off also offers to
  remove the addresses already stored, from both logs. Distinct viewers are
  still told apart. Migration 0016 adds the share lineage and the
  `conversation_share_opens` table.
- **Preview as shared.** The `⋯` menu's new entry opens the conversation as
  a share link shows it, without creating one: what viewers get instead of a
  path is marked green, whatever still looks like a path amber.
- **Sub-agent records in shared views.** A sub-agent's row in a shared
  conversation now opens its record, read-only and without Stop, filtered
  like the rest of the share.

- **Wrong tokens lock an address out for a minute.** Ten wrong tokens from
  one address within a minute (a Bearer header, the cookie, the sign-in field
  or a Socket.IO handshake) make the relay answer that address `429` with
  `Retry-After` until the minute is over, the right token included, and the
  sign-in page says how long to wait. The same stale value repeated counts
  once, so a tab with an old cookie does not lock you out. Requests from the
  relay host itself that no proxy forwarded are never locked out, so the
  relay's own workers and agent tools keep working.
- **About OAR in the ⋯ menu.** A new entry, "ℹ️ About OAR · <version>",
  opens what this relay is and has done: version, commit (for a git
  checkout) and when the relay started; each provider that is on, with its
  CLI and SDK version and whether it is online; conversations, turns and
  messages since the first conversation, turns per provider, and the usage
  the providers report (Copilot premium requests, Cursor and Grok tokens and
  cost, Claude Cloud cost); uptime, database size and running workers. With
  the opt-in update check on it names the latest version, otherwise it says
  where to turn the check on. Shared viewers do not get the entry. The data
  comes from the new `GET /api/about`, which counts large databases in small
  steps and keeps the totals for a minute.

### Changed

- **A stopped or renewed share link answers a plain 404**, the page included,
  exactly like a link that never existed, and a shared page that is still open
  stops at its next refresh instead of polling on. The address in the access
  log and in the status log of shared reads is now the one the relay trusts
  through its `trustProxy` setting; a forwarded header from an untrusted peer
  no longer sets it.

- **A share link no longer carries the relay host's paths.** The relay
  filters what it serves to shared viewers, by **Paths and file names** in
  Settings › Sharing: show every path, hide the path and keep the file name
  (the default), or hide both. Tool lines, thoughts, replies, attachments and sub-agent records all
  pass through it; before, only the viewer's browser shortened the paths in
  tool lines, and attachments carried their full path on the host. Free text
  is filtered on a best-effort basis: relative paths are left as they are.

- **A long press on a sidebar row opens its menu when the finger lifts**, no
  longer while it is still down: a long press that then moves drags the row
  instead. Where rows cannot move (the Archived view, under a filter, on a
  group's own line) the menu still opens during the press.

- **A reply to another agent's note is no longer folded away.** Only the
  note itself folds into its row now, "note from linux-test · report builder ·
  answered below"; the session's reply to it always shows, like a reply to
  you, because it may hold a line for you. A turn you steered a message into
  folds its note too, since nothing of yours is behind the row any more. The
  ⌄ button's badge counts the note and the reply as two rows.

- **A conversation no longer scrolls down by itself while you read further
  up.** It only moves when you are at its end, or when you have just sent a
  message yourself. Anywhere else it stays exactly where it is, whatever
  lands: a reply, a relay event, another agent's note, a question, an approval
  or a plan board. The ⌄ button then tells you: it turns blue with a count
  (or a dot while a reply is still being written) when something new is
  below, and amber with a "?" when a question or an approval waits for your
  answer; a screen reader hears both. The text you are reading also keeps its
  place when the reply you are in the middle of is finished and when the
  conversation reloads. New in Settings › General: "Jump to the end when I
  send a message", on by default and saved in the browser; switch it off and
  your own messages leave you where you are as well.

- The npm package guard allows 7.25 MiB unpacked and 490 entries (was 6.75
  MiB and 450); session groups, the stored previews, the background-task
  resync, the transcript anchor, share management, path privacy in shared
  views and About OAR grew the server and the app to about 7.05 MiB and 485
  entries.

- **Restart web relay, cancelling a queued restart and Empty queue work from
  every signed-in device.** They were meant for the relay host only, but the
  check let everything through a tunnel or a proxy on the same machine and
  refused only a direct LAN connection; they now need the token and nothing
  else. The other way round, the session-worker socket and the image-operation
  run now answer only requests from the relay host itself: a loopback peer
  with no `cf-ray` or other tunnel marker and no `X-Forwarded-For`,
  `Forwarded` or `X-Real-IP`. A same-host proxy that adds no marker no longer
  reaches them.

- **A `?token=` signs in the page only.** The page takes it out of the address
  and signs in with it as before; API, file and asset URLs now accept the
  token in the `Authorization` header or the cookie only, and a Socket.IO
  handshake no longer reads a `token` query.

- **The live Socket.IO channel accepts the relay's own origin only** (it
  accepted any). The host compared is the one the browser addressed,
  `X-Forwarded-Host` included when a trusted proxy sends it; for a proxy that
  rewrites the `Host` header, list the public origin in the new
  `allowedOrigins` setting.

### Fixed

- **Day/Night is back in the ⋯ menu.** Since 0.9.10 the entry showed only in
  a shared view; everywhere else, on every screen size, it was gone from the
  menu. It is there again whenever you are signed in, with or without a
  conversation open, and stays the one entry of a shared view.

- **A shared conversation no longer marks every reply "ran on" its own
  provider.** In a shared link to a Claude, Cursor, Grok or OpenAI
  conversation, each reply carried the red `ran on claude` (etc.) chip, as if
  the turn had run on the wrong provider. The shared view now knows which
  provider the conversation is bound to, and shows the chip only when a reply
  really ran on another one; with no provider bound it shows none.

- **A wide table in the file reader scrolls sideways.** A markdown table wider
  than the reader made the whole page scroll sideways, and a sideways swipe to
  read the rest of it turned to the next file instead. The table now scrolls
  in its own box, as code blocks do; a swipe that starts on it stays in the
  file.

- **A worker no longer stops reconnecting after a relay restart.** On Node
  22, a worker whose reconnect reached a relay that was not ready yet gave up
  for good: its process kept running without a connection, the relay started
  no new one while that process lived, and every message to the session
  stayed queued until the worker was killed and launched by hand. A failed
  connect now always leads to the next attempt, with the usual backoff of up
  to 8 seconds. As a safety net, the relay replaces a worker that has had no
  connection for 60 seconds while a message waits for it: it stops the old
  process and starts a new one, which then takes the message. It never does
  so while a turn or background work of that session is running, and logs a
  `WORKER DETACHED` line when it does.

- **A relay restart no longer forgets running background tasks.** A session
  with a background shell or sub-agent still running read as idle after the
  relay restarted: its task panel was empty, **Suspend host** saw nothing
  to wait for, and a watching session could be told `all_idle`. The relay
  now asks each worker for its tasks again on the worker's next heartbeat,
  and the tasks come back with their original start time. A session whose
  worker was started before this update shows "background work, details not
  reported since the relay restarted" until it reports. For the first 45
  seconds after a relay start a suspend waits for sessions that are still
  reporting, and a task that ended while the relay was away still reports
  its end.

- **Workers start when no `node` is on the relay's PATH.** A relay started
  by the Windows system-startup task, before anyone signed in, ran fine, but
  none of its workers ever started: they were launched with a bare `node`
  that the task's PATH did not have, Windows reported the failure in a
  dialog no one could see, and the log showed only a heartbeat timeout
  every 90 seconds. Workers now run on the relay's own Node by its full path
  on every platform, tmux included; `COPILOT_WEB_RELAY_NODE` still overrides
  it. That Node's folder is added at the end of a worker's PATH when the PATH
  lacks it, so the CLIs and commands a worker starts find a `node` too; a
  PATH that has one keeps it.

- **A worker that cannot be started says why.** On Windows, a launch whose
  `start` command fails or never returns now fails at once, naming the
  program, and the conversation's launch note shows it; before, the relay
  waited for a heartbeat that never came. The relay log names the command
  and the PATH, SystemRoot and ComSpec it was started with, also when a
  launch saw no worker process yet, and a failed process-list read logs its
  exit code and error output. Windows' own programs (PowerShell, schtasks,
  taskkill and others) are called by their full path. Changing the launch
  folder and the Windows autostart setting show the relay's reason when they
  fail, not a bare "Failed to …", and an autostart read that fails is logged.

- **The Windows system-startup launcher copes with an early boot.** The
  launcher OAR generates adds Node's folder at the end of PATH and waits up
  to two minutes for the `%TEMP%` folder to exist before it starts the relay
  (a temp folder on a drive that a startup script creates later no longer
  makes the relay and its CLIs fail); a wait that runs out is logged next to
  the launcher. Settings now names how a boot task or launcher differs from
  the generated one (a missing boot delay, an edited launcher) instead of
  treating it as a failure; selecting "At system startup" again regenerates
  both and keeps a changed launcher as a `.bak` copy. A boot task that cannot
  be read no longer breaks the setting.

- **Preview links survive a relay restart.** A preview lived only in the
  relay's memory, so an update, a queued restart or a crash turned every
  preview link into a 404, and publishing again gave a new link. Previews are
  now kept in the relay's database and restored when it starts, each checked
  again: a folder preview while its folder is still inside the workspace root,
  a dev-server preview until the machine reboots (on Windows with fast
  startup, until a Restart: Shut down and power-on is not seen as one).
  Publishing the same port or folder again in a conversation returns the same
  link. Deleting a conversation, also through a cache rebuild, closes its
  previews; archiving keeps them. Settings → Previews shows when each preview
  was published and last opened, and the limit of 8 names the oldest ones and
  how to close them. Relay logs no longer carry a preview's token; a publicly
  shared transcript shows a preview card with its label only and removes every
  preview link quoted in its text, also one cut short by a reply still being
  written. A preview the relay cannot check at a start (a busy database, an
  unreadable folder) is not served, shows as such in Settings, and is checked
  again every 15 s for ten minutes. The table comes with migration 0013, which
  runs by itself on the first start; the npm package gains two modules for it.

- **An install gets the dependency versions the release was tested with.**
  The package asked for each of its dependencies "this version or newer", so
  an install or update fetched whatever was newest that day, e.g. a newer
  Copilot SDK than any release was tested with. The packages OAR depends on
  directly (the Claude, Copilot and Cursor SDKs among them) are now pinned to
  exact versions; a newer one arrives with an OAR update. Packages those
  depend on still follow their own version ranges.

- **Restart web relay no longer reports success when the relay refuses it.**
  A refused request said "Relay restart requested"; it now shows the relay's
  reason, and a request that got no answer says so instead of claiming
  success. The restart after a feature-flag change and cancelling a queued
  restart report their errors the same way, and Empty queue names the reason
  it failed.

- **Forwarded headers count only from a trusted proxy everywhere.** The
  shared-view presence limit read `X-Forwarded-For` and `X-Real-IP` and the
  share links read `X-Forwarded-Host` and `X-Forwarded-Proto` straight from the
  request, so a direct client could pick its own rate-limit bucket or the
  host of a new share link. Both now follow the `trustProxy` setting.

- **`tunnelMarkerHeaders: []` in the config no longer switches off
  `COPILOT_TUNNEL_MARKER_HEADERS`.** The two lists are merged, with `cf-ray`
  always included.

## [0.9.10] — 2026-10-12

Highlights: sessions watch other sessions. An agent subscribes to sessions on
its own relay or on a paired one and is woken by what happens there:
questions waiting for an answer, errors, replies, finished background work,
sessions gone quiet. A subscription only notifies; it approves nothing, and
the first one in a conversation asks you on a card. Also new: a sub-agent's
whole record opens in a viewer, a note between agents and its reply fold into
one row, `remote_relay` reports what the provider plans have left, the file
browser creates, renames and deletes folders and files, a ⌄ button jumps back
to the latest message, archiving an active session asks first, and Settings
opens with no conversation open.

### Upgrade notes

- **Running sessions pick up the new tools when their worker restarts.** A
  session worker builds its `remote_relay` tool when it starts, so a worker
  that was already running before the update offers neither `subscribe` nor
  `usage`, and records no sub-agent timeline, until it is restarted: **☠️
  Kill session** on an idle session is enough, the next message starts a new
  worker. The database migrations run by themselves on the first start.

### Added

- **A session can watch other sessions and be woken by what happens there.**
  With `remote_relay`'s new `subscribe` an agent asks to be told about
  questions waiting for an answer, errors (a failed turn, the usage limit, a
  worker that died), replies, background agents and shell tasks that finish
  or fail, sessions that went quiet while working, and the moment nothing
  runs any more, for listed sessions or all of them. OAR writes a short event
  message into the watcher's conversation: a new turn when it is idle, a
  steer into the running turn where the provider steers, the next turn
  otherwise. The message says it is automated and approves nothing, and shows
  as a compact row, never as one of your messages. Events within 30 s come
  together; past 20 wake-ups an hour the rest comes as a digest every ten
  minutes, while questions and errors still come at once. An optional
  heartbeat says the watching works while anything runs. Subscriptions
  survive a restart and end on unsubscribe, when the watcher or the watched
  session is archived, or after firing once. The first subscribe of a
  conversation, and any to all sessions, asks you on an approval card;
  `transfer_subscriptions` hands every subscription of an old watcher to a
  new one after your approval. The watcher's header shows **watching N
  sessions** with an Unsubscribe button per subscription, and a watched
  session shows a **watched** badge.

- **Watch sessions on a paired relay.** `subscribe`, `unsubscribe`,
  `list_subscriptions` and `transfer_subscriptions` also take a paired
  relay, with the same events and options. The relay must be unlocked in
  the conversation and allow at least reading, and the other relay must
  accept other relays' agents; the approval card names that relay, and
  nothing is asked there. This relay fetches the events every few seconds
  over the pairing (a pairing in one direction is enough), and they arrive
  like those of its own sessions, their lines starting with the relay's
  name. If the link drops, the other relay keeps what happens (up to 500
  events per subscription, for 7 days) and delivers it as one row tagged
  **replayed** once it answers again, questions and errors first, between
  "link lost" and "link restored". Subscriptions survive restarts of either
  relay and end on unsubscribe (reaching the other relay later if it was
  offline), when the watcher or the watched session is archived, or when
  the pairing is removed. An older relay answers that it needs an update.

- **list_sessions and read_session say what a session is doing.** `state`
  is `running_turn`, `background_only` or `idle`, and `tasks` lists its
  background agents and shell tasks with when they started, when they last
  did something, how they ended and the exit code where it is known. A
  session with background agents running no longer reads as inactive.

- **Agents can check what the provider plans have left.** `remote_relay`'s
  new `usage` action answers, for the relay an agent runs on or a paired
  one, what each provider's plan has left: Cursor's spend against its
  limit and when it resets, Claude's windows and whether a usage limit has
  paused turns, Copilot and Grok where they are tracked; a provider that is
  not set up says so. It needs only read permission and returns no account
  names, addresses or tokens.

- **Notes between agents fold away.** A prompt another agent sent a
  session, from a paired relay or from this one, and the session's reply to
  it show as one row, "note from linux-test · report builder · replied",
  which opens to both, on a desktop and on a phone. Your own messages and
  the replies to them stay as they are, and a turn you steered a message
  into, or one with a question or card open for you, is never folded. A
  note still being worked on stays open and folds by itself once it is
  answered; one you fold or open yourself stays as you left it.

- **Open a sub-agent's whole record.** A sub-agent's title in the composer's
  background-task panel opens a viewer with everything the agent did, in
  order: its thoughts, every tool call with its full input and its result,
  its reply text and the agents it started itself, live while it runs. The
  finished reply lists the turn's sub-agents as the same rows, with model,
  type, tokens, time and how they ended, so the record stays one click away.
  A child agent opens in place, and back returns to its parent. Stop is in
  the viewer too. Claude records everything; Copilot and Cursor show what
  they report. A tool result is kept to its first 4 KB, and a record to 2000
  entries. Only a page with the viewer open receives the record as it grows.

- **Choose how long sub-agent tool output is kept.** Settings → General →
  **Keep sub-agent tool output** offers 7, 14, 30 or 90 days (the default)
  or always. Once a finished agent's record is older than that, its tool
  inputs and results are removed, once a day; its thoughts, its reply, its
  notes and the one-line summary of each tool call stay, and the viewer says
  what was removed.

- **Folders can be created in the file browser.** A **📁+ New folder**
  button in the toolbar opens a row at the top of the folder pane; the name
  is typed there and Enter creates the folder inside the open one and opens
  it. It works in the repository, on the drives and in the session folder,
  and in the folder picker of **New chat** and **Change CWD**, so a new
  project folder can be made and picked in one go. A taken name or a name
  the system refuses is reported under the input.

- **Files and folders can be renamed and deleted in the file browser.** A
  right-click, or a long press on a phone, on a folder in the tree or a file
  in the folder pane opens a menu with **Rename** and **Delete**; a folder's
  menu also offers **New folder here**. Rename edits the name in place: Enter
  saves, Escape cancels, and an unchanged name is a cancel. Delete asks in a
  dialog that says what goes: a file, an empty folder, or a folder with so
  many files and folders in it; for a folder with content the folder's name
  must be typed before the red button enables. Links are never followed or
  changed; roots (the repository root, `/`, a drive, the session folder)
  cannot be renamed or deleted, and the session folder is read-only apart
  from new folders.

- **Jump back to the latest message.** A round ⌄ button above the composer
  fades in once the transcript is about a screen above its end, and its
  badge counts the rows that arrived since (an agent's folded exchange
  counts once). A click goes back to the end, smoothly up to three screens
  away and at once beyond, and the transcript follows new rows again; from
  a search result or a pin deep in the history it loads the end.

### Changed

- **Archiving a session whose process is still active asks first.** A green
  session, idle or working, now opens "Archive this session? Its process is
  still active." from the row's 🗄, its menu and the chat menu alike; Cancel
  or Escape keeps it. An inactive session archives at once, as before.

- **A message from another device no longer pulls a reader who scrolled up
  down to the end.** Another client's message, an agent's prompt included,
  is followed like any live row: only while the transcript is at its end.

- The npm package guard allows 6.75 MiB unpacked (was 6.5 MiB); the
  sub-agent records and the event subscriptions, now across paired relays,
  grew the server.

### Fixed

- **A dropped websocket can no longer take the relay down.** A browser that
  reset its connection while a preview's websocket, or any websocket to the
  relay, was still being set up ended the whole relay with `read ECONNRESET`.

- **A queued relay restart no longer waits forever on a busy relay.** The
  restart used to wait for the whole queue to empty while new messages kept
  being handed to workers, so each new turn postponed it again. It now waits
  for the running turns only; queued messages are held until the relay is
  back and run then. The banner says which.

- **Waking from sleep no longer restarts the running turns.** After the host
  slept for hours, every worker heartbeat looked hours old the moment the
  relay's timer fired again, so live turns were recovered as stale and their
  messages delivered a second time while the workers' own replies were
  refused, hundreds of warnings in minutes. The relay now notices the clock
  jump and gives live workers a full inactivity window to report before
  anything is recovered; a superseded attempt's refusals are logged once and
  summarized, not line by line.

- **A Cursor turn waiting on a long command is no longer ended as stalled.**
  When the agent started a command in the background and then waited for
  it, the wait counted as a model request, and the turn was ended after five
  minutes of quiet. The wait now gets the 30 minutes a running tool gets.

- **An event's fields cannot add lines to a watcher's event message.** A
  line break in a session title, a task description or a field of a paired
  relay's event could start a line without the `[relay event]` prefix. Every
  field is now written as one line, and what a paired relay sends is stored
  field by field from a fixed list, never as the payload it sent.

- **The relay event tables no longer grow without bound.** Delivered events
  and ended subscriptions were never deleted, and the retention check for
  paired relays scanned the whole event table every 30 seconds. Delivered
  events now go after two hours (the wake-up count reads the last hour),
  ended subscriptions after a week, and the check uses its index.

- **The "watching N sessions" list opens in full.** The header cut it off,
  so on a phone it did not show at all. It now opens under the chip on top
  of the page, and Escape or a tap elsewhere closes it.

- **Sub-agent runs a worker never closed no longer count as running work.**
  A run whose worker went away without reporting its end stayed `running`
  for good, so a subscription to all sessions never saw `all_idle` and
  reported the session stalled over and over, and the suspend watchdog saw
  work. Such runs are now closed shortly after the relay starts and every
  ten minutes (never while their worker is alive), and a run row not touched
  for a day is not counted meanwhile.

- **A background agent's output stays with the turn that started it.** Its
  thoughts and tool calls no longer land in a later turn's reply, and between
  turns they are no longer lost.

- **A background agent no longer shows as finished the moment it starts.**
  Its row now ends when the agent does.

- **A sub-agent stopped by a failed turn or a worker crash settles on screen
  without a reload.** The update used to arrive without its turn, and the
  page ignored it.

- **The transcript keeps following the live reply when a background task
  starts.** The task panel appearing, opening or growing shrank the
  transcript from below and left it that much short of the end, so the next
  live row stopped following. It now stays at the end.

- **The transcript follows the agent's reply as it streams in.** Each piece
  of streamed text was scrolled to before it was shown, so the first new
  line left the reader short of the end and the rest was not followed.

- **Going back to the end while a turn finishes sticks.** The reload at the
  end of a turn put a reader back where they were when it was asked for, so
  scrolling to the end, or pressing ⌄, during it was undone and the next
  rows were not followed. It now keeps where the reader is when it lands.

- **⌄ no longer opens the keyboard on a phone.** The composer is no longer
  focused when the page loads on a phone, and ⌄ keeps it focused only while
  the keyboard is already open, so a tap on it just scrolls.

- **A message that arrives while the conversation reloads stays on screen.**
  A reload asked for just before another client's message or a reply landed
  rebuilt the transcript without it, until the next reload. The reload now
  asks again when rows arrived on the way.

- **A message sent right after switching conversations shows up where it was
  sent.** A quick run through the list, or a click back on the conversation
  still open, could hand the view to an earlier click once the draft of the
  conversation left behind had saved. The message then went to that
  conversation, or its bubble and the live reply stayed hidden until the
  conversation was opened again. A click now opens its conversation at once.

- **The live reply stays on screen right after a send.** A poll answer read
  just before the agent took the message could end the turn on the page, and
  a reply update lost on a busy connection left the bubble empty; both waited
  for the conversation to be opened again.

- **Settings opens with no conversation open.** On a fresh install the ⋯
  menu did nothing until a chat existed, so no provider could be turned on.
  The menu now works on an empty screen, with the entries that need a
  conversation left out, and the empty screen and New Chat point to
  Settings → Providers until a provider is ready instead of starting a
  Copilot chat that cannot run.

## [0.9.9] — 2026-10-07

Highlights: `oar` opens a menu and gains stop, restart, status, url and
service commands, and setup asks for access and port; files open in a
fullscreen viewer with galleries to swipe through, and a PDF opens in the
browser; messages can be pinned; a downloaded file is the file as it is now,
and no cache may keep an API answer; the built-in Cloudflare tunnel uses the
`cloudflared` you installed instead of a bundled copy; the three provider
SDKs are current.

### Upgrade notes

- **The built-in Cloudflare tunnel needs `cloudflared` installed on the relay
  host.** An install that ran the tunnel (`cloudflaredTunnel` in the config)
  on the copy that came with OAR loses the tunnel after this update until
  `cloudflared` is installed: `winget install --id Cloudflare.cloudflared`
  on Windows, `brew install cloudflared` on macOS, Cloudflare's package
  repository on Linux (<https://pkg.cloudflare.com/>). The relay itself
  starts and works locally in the meantime. Installs with
  `cloudflaredTunnel.binary` set, with `cloudflared` on the `PATH`, or
  with a tunnel that runs outside OAR are not affected.

### Added

- **The file viewer fills the screen.** A file opened from the file browser
  or from a chat takes the whole screen: pictures, video and audio on black,
  text in a column that reads well on a wide screen. The title, the toolbar
  and the meta line float over the content; a tap on the content hides them
  and brings them back, and while a video or an audio file plays they fade
  by themselves after three seconds, as players do. Audio files play in the
  viewer. A PDF, which the viewer cannot show, is a card with **Open in new
  tab** (the browser's own viewer) next to **Download**.
- **Swipe through a folder, or through a chat's media.** A file opened from
  the browser's folder pane carries its neighbours along: a sideways swipe
  shows the next or the previous file, as do the arrow keys and the two
  buttons below with the position between them. A picture or an attachment
  tapped in a chat opens with every image, video and audio file of the
  conversation to swipe through, oldest to newest. Neighbours are fetched
  ahead, so a swipe lands on the file and not on "Fetching…".
- **The back gesture closes the viewer, and a swipe down dismisses it.** On
  a phone the system back gesture closed the app; it now closes the viewer
  and nothing else, and the address never changes. A swipe down on a picture,
  a player or a card lets the content follow the finger and then go.
- **The back button never closes the installed app.** In the app installed
  from the browser (Android, iOS, desktop), pressing back with nothing left
  to go back to used to close it. From the first touch on, the app keeps
  one entry beneath its own and steps back onto it: back closes the file
  viewer and nothing more, and a back with nothing left to close shows
  *Press back again to close the app* — a second press without a touch in
  between closes it, as phone apps do. (Before any touch the browser lets
  back leave on purpose; a page cannot change that.) In a browser tab the
  back button is the browser's as before.
- **`oar` opens a menu.** In a terminal, `oar` shows whether the relay runs,
  its version, URL, port, access and service, and offers Start, Stop, Restart,
  Show URL and QR code, Settings, Install or remove the service, Update,
  Doctor and Copilot session (arrow keys or digits, Enter, `q`). Without a
  terminal it prints the status and the usage.
- **`oar stop`, `oar restart`, `oar status`, `oar url`, `oar service`.** Stop
  and restart wait for running turns (the systemd service is stopped and
  restarted by systemd). `oar status` exits 0 when the relay runs and 3 when
  it does not. `oar url` prints the relay URL again. `oar service install`,
  `remove` and `status` manage the start at login: the systemd user service
  on Linux, the sign-in autostart on Windows; on macOS, and on a Linux
  without a systemd user session, the command says so and names `oar start`.
- **`oar setup` asks for access and port, with options for each.** In a
  terminal, setup asks for a new token, the access (this machine only, or
  LAN) and the port, each with its current value; Enter keeps it. `--port`,
  `--lan`, `--local` and `--new-token` answer without a question, and
  `--defaults` keeps everything of an existing config.
- **WSL: a port has to be free on Windows too.** In WSL's default networking
  a port can be free in the distro while a Windows program listens on it, and
  a Windows browser's `localhost` then reaches that program. A new config now
  takes the first port that is free on both sides, setup refuses a port
  Windows holds, and `oar start`, `oar status`, `oar doctor` and `oar setup`
  warn when Windows holds the relay's port. Where Windows cannot be asked,
  nothing changes.
- **Pin messages in a conversation.** Every message has a **Pin** button
  beside **Hide**. A conversation with pins shows a **📍** button with their
  count in its header; it opens the list of pinned messages, each with a short
  preview. A row scrolls to its message, also one far up in the history, and
  **🗑** unpins it. Pins are stored on the relay, appear on every open device
  at once, and are not part of the shared view. At most 100 per conversation.

### Changed

- **The Copilot terminal session is `oar copilot`.** `oar` alone no longer
  starts the relay and `gh copilot`. `oar copilot [-- <args>]` does; the old
  forms with an option and no command (`oar -- <args>`,
  `oar --install-extension`, `oar --no-install-extension`,
  `oar --migrate-from <dir>`) still run it.
- **Setup no longer asks about the tunnel or the service.** The service is
  `oar service install`; the tunnel is set in the config
  ([Remote access](README.md#remote-access)). `oar setup --start` still
  installs the service where a systemd user session exists.
- **A QR code only for an address a phone can reach.** With LAN access the
  URL and the QR code carry the LAN address. With access for this machine
  only, setup prints the localhost URL and one line on how to get phone
  access, and no QR code. In WSL a LAN address is internal to WSL: setup says
  so and names the two ways out, a tunnel or WSL's mirrored networking.
- The npm package guard allows 6.5 MiB unpacked (was 6 MiB); the command line
  grew by the menu and the new commands, and the app by the pinned messages
  and the file viewer.
- **A tunnel without `cloudflared` says so.** When the built-in Cloudflare
  tunnel is switched on and no `cloudflared` is found, the relay starts as
  usual, the tunnel stays off, and the status dot's tooltip, `oar doctor` and
  the server log name the install command for the system. The relay looks
  again every minute and starts the tunnel once `cloudflared` is there. With
  `cloudflaredTunnel.required` the queue stays paused until the tunnel is
  connected, as before.
- **`--allow-scripts` lists two packages.** A manual install on npm 12 is now
  `npm install -g --allow-scripts=better-sqlite3,koffi @oar-sh/oar`;
  `oar update` and the **Update** button pass the same list.
- `@github/copilot-sdk` 1.0.17 (bundled Copilot CLI 1.0.93): typed structured
  outputs for `sendAndWait`, structured JSON-RPC error data, an experimental
  `setTools()` to replace a session's client tools mid-session, sub-agent
  start/stop hooks, and the new session events `tool.shell_output` and
  `human_response.recorded`. The extension entry renames `factories` to
  `workflows`; OAR passes neither. The package now pins its own dependencies
  exactly, so it carries its own `zod` 4.3.6.
- `@anthropic-ai/claude-agent-sdk` 0.3.292 (bundled Claude Code 2.1.292).
  Of the nine releases since 0.3.283 these touch the relay's worker: a
  cut-short or interrupted streaming reply now always ends with its
  `message_stop` (0.3.287, 0.3.290), so the turn-liveness watchdog sees the
  end of the model's output; a follow-up turn woken by a finished background
  agent no longer fails its hooks, `canUseTool` and SDK MCP calls with
  "Stream closed" (0.3.284); `commands_changed` no longer arrives before
  `init` (0.3.287); a user message replayed under the same `uuid` while the
  first copy still waits is no longer replayed twice (0.3.290); subagent
  `assistant`/`user` messages carry `agent_id`, task events carry
  `parent_task_id` and `run_id`, and `background_tasks_changed` for a
  finishing task now arrives after its `task_updated` and `task_notification`
  (0.3.292). An omitted `permissionMode` is now left to Claude Code (0.3.286);
  the worker always passes one.
- `@cursor/sdk` 1.0.36 (additive API changes only): an opt-in
  `subagentInherit` for `Task` child sessions, `sessionId` in the custom-tool
  context, and the SDK's *default* agent-store path now derives from SHA-256
  with a one-time rename of the old MD5-named store. OAR passes its own
  `stateRoot`, so its stores under `data/cursor-agents` keep their layout.
  The package dropped its `@connectrpc/connect-node` dependency.

### Removed

- **The bundled `cloudflared`.** OAR no longer installs the `cloudflared`
  npm package, which downloaded the binary during the install. The tunnel
  runs the `cloudflared` named in `cloudflaredTunnel.binary` (or
  `COPILOT_CLOUDFLARED_BINARY`), or else the one on the `PATH`.

### Fixed

- **A jump into the history stays where it landed.** After opening a search
  result in an older part of a conversation, the page put the end of the
  conversation back as soon as it refreshed itself: within a second while a
  turn was running, and whenever a turn ended or the connection came back.
  The window you jumped to now stays until you scroll down to the newest
  message. The same holds for a jump to a pinned message.
- **On a phone, the Pin button of a message can be tapped.** A tap on a bubble
  reveals its Pin and Hide buttons, but the reveal hung on the hover state the
  tap leaves behind, which the browser drops at the next scroll or layout
  change (seen on Linux), and the share-visibility line then took the tap
  instead of the button. The tap now holds the reveal until a tap lands
  outside the bubble.
- **A PDF opens in the browser's viewer again.** Served files carry a
  `Content-Security-Policy` with `sandbox` so a worker-written file can never
  run as script on the relay's origin; browsers refuse to show a sandboxed
  PDF in their built-in viewer, so "open in a new tab" turned into a
  download. A PDF alone is now served without the `sandbox` directive (PDF
  viewers run no document script) and may be framed by the relay's own
  origin; HTML, SVG and every other type keep the full lock-down.
- **Audio files were an opaque download.** No audio type was known, so an
  `.mp3` or `.wav` went out as `application/octet-stream` with a download
  disposition. Audio types are served as such, previewed as audio, and
  `.bmp` and `.avif` are served as images.
- **An SVG can be previewed.** It was served as plain text so that a
  worker-written SVG could never run as a page on the relay's origin, and
  an `<img>` refuses plain text: the viewer and the file browser's
  thumbnails showed a broken picture. An SVG now keeps its type; the
  `sandbox` in every served file's `Content-Security-Policy` still denies
  it script and an origin if it is opened as a page.
- **Uploaded video can seek.** A video attachment in a chat was streamed
  without range support, so the player could not jump; it now goes through
  the same range-aware file serving as a workspace file, and so does a
  shared conversation's attachment. Their long-lived caching stays.
- **A file with a Japanese, Chinese or emoji name can be served again.** Its
  name went into `Content-Disposition` as is, which the HTTP layer refuses
  for characters outside Latin-1, so such a workspace file, upload or shared
  attachment failed with a server error and left a file handle open each
  time. The header now carries an ASCII fallback and the full name in the
  `filename*` form, so the file opens and is saved under its own name.
- **A changed file is downloaded as it is now.** The **Download** button of
  the file viewer handed back an older copy of a file that had been written
  again under the same name. Three things were wrong:
  - A click on Download did not download: since 0.9.0 every link click was
    turned into "open in a new tab", so the link's own file name was dropped
    and a phone showed or saved the file under its plain name, next to (or
    instead of) the copy it already had. Download links are left to the
    browser again.
  - A file fetched within two seconds of a change arrived cut to its
    previous length, because the announced length came from an older read
    than the bytes. Length, validators and bytes now come from one open file.
  - The address and the saved name never changed. The link now carries the
    file's version (`v=…`), and the file is saved with the time it was last
    changed, `report.pdf` as `report (1005-0719).pdf`.
- **No cache between the relay and you may keep an answer.** Every API
  answer, errors included, now says `Cache-Control: no-store` unless the route
  sets its own value, and every answer carries `CDN-Cache-Control: no-store`
  and `Cloudflare-CDN-Cache-Control: no-store`, which bind a CDN in front of
  a tunnel whatever cache rule its zone has. Served files also carry an
  `ETag` and `Last-Modified`.
- **A file preview could stop the relay.** The preview and file routes used a
  cache they were never given, so dropping a stale entry threw; in the
  preview route that happened outside any handler and ended the process.
- **A changed token, port or access reaches the running relay.** `oar setup`
  wrote the new value while the relay kept the old one, so the relay refused
  the token in its own config. Setup now restarts a running relay after such
  a change (in a terminal it asks first), with the old token on the old port,
  and waits until the relay answers with the new settings. If you decline, or
  the relay is still busy with a turn, `oar status`, `oar stop` and
  `oar restart` still find it.
- **The command may follow its options, and an unknown one starts nothing.**
  `oar --port 3339 setup` and `oar --setup` used to start the relay and
  `gh copilot` instead of running setup. The command is now found wherever it
  stands, `--setup`, `--start`, `--stop` and `--status` name it too, and an
  unknown command or option prints the usage and exits with code 2.
- **`oar copilot` checks the relay on its port, and says when `gh` is
  missing.** A lock file alone no longer counts as a running relay: the relay
  has to answer on the port. Without the GitHub CLI the command says so and
  starts nothing, instead of *spawn gh ENOENT*.
- **Ctrl+C in a prompt** ends the command quietly with exit code 130 instead
  of *Unhandled error*.


## [0.9.8] — 2026-10-04

Highlights: OAR has a logo, an otter, with icons that follow Day and Night
mode and a start screen that continues the phone's launch screen; a
*Compacting context…* line shows while a Claude session compacts, and a
changed auto-compact window now really applies; the one-line installer
finishes the job and `oar start` brings the relay up without a session;
scrollbars are easier to grab with a mouse.

### Added

- **The otter logo, matching Day and Night mode.** OAR has a new logo. The
  start screen and the sign-in box show it on a white tile in Day mode and on
  a dark tile in Night mode, and only the matching file is loaded. The tab
  icon, the toolbar colour and the installed app's icon and launch background
  follow the Theme setting too (Android launchers get a full-bleed icon that
  fills their shape), and the theme is applied before the first
  paint, so Day mode no longer starts with a dark screen. On Android the
  installed app's own launch screen updates when the system refreshes the
  app, which can take a day.
- **The installed app starts in one motion.** The start screen continues the
  phone's launch screen: the otter stands where and as large as the launch
  screen showed it, then slides up and shrinks while *Connecting to OAR…*
  fades in below. Without a stored token it travels on into the sign-in box,
  which fades in around it. Launch screen, start screen and status bar share
  one colour, so no plate shows around the logo. The app waits for the
  animation (under a second); a browser tab starts at once as before, and so
  does an installed app when motion is reduced in the system settings.
- **A compaction shows while it runs.** When a Claude session starts
  compacting its context, a *Compacting context…* line appears above the
  running turn and its bubble says *Compacting the conversation…*. When the
  compaction ends, the same line becomes *Context compacted · 120k → 40k
  tokens*; one that ends without a result leaves no line.
- **`oar start`, and `oar setup --start`.** `oar start` starts the relay of a
  global install in the background, without a Copilot session tied to it
  (through the systemd user service when one is installed), and prints the
  relay URL. `oar setup --start` does the whole job without a question: where
  a systemd user session exists it writes and enables the service and enables
  lingering, elsewhere it starts the relay in the background. `oar setup
  --port <port>` sets the port; a new config otherwise takes the first free
  port from 3333 on.
- **The macOS and Linux installer does everything after one confirmation.**
  `curl -fsSL oar.sh/install | sh` prints what it will do, asks once (`--yes`
  skips the question), then installs OAR and starts the relay. Without
  Node.js, or with one older than 22.13, it downloads Node.js 24 from
  nodejs.org into `~/.oar/runtime/node` for OAR alone. Nothing needs root.

### Changed

- **Scrollbars are easier to grab with a mouse.** A scrollbar doubles its
  width while the pointer is on it and goes back to thin 2.5 seconds after
  the pointer left. The space for the wide scrollbar is always kept, so
  nothing on the page moves when it grows. Touch devices are unchanged.

- **The auto-compact window slider saves when the 🧠 modal closes.** Moving
  it only changes the label and the notes beneath it; the value is saved
  when the modal is closed, and setting it back sends nothing. A notice
  warns when the new window is below what the conversation already uses
  (*The conversation will be compacted on the next message.*), and another
  says when the change takes effect: after the current turn, when
  background work has finished, or on the next message. The modal's
  headline reads `60.9k used · compaction window 100.0k · model limit 1M`.

### Fixed

- **`oar start` no longer mistakes a leftover lock or another program for a
  running relay.** It asks the relay itself: only an answer to OAR's own status
  call with the configured token counts as running. A lock left behind by a
  relay that did not stop cleanly is removed and the relay is started; if
  another program holds the port, `oar start` says so and names
  `oar setup --port`.
- **A new config no longer picks a port that is in use on Windows.** The
  free-port check binds the loopback addresses as well as all interfaces and
  tries a connection, since Windows allows a wildcard bind beside a listener
  on 127.0.0.1 alone.
- **The compaction line survives a busy turn.** The live *Compacting context…*
  / *Context compacted* line used to disappear after two dozen further
  activity lines until the next reload.
- **The auto-compact slider is saved when the page closes.** Closing the tab
  or the app with the context window still open used to drop a moved slider.

- **A "Compacting context…" line no longer stays on a waiting message.** When
  the session compacted while a message waited behind a turn the agent had
  opened itself, the line stayed on the waiting message for its whole turn.

- **A new auto-compact window now reaches a running Claude session.** The
  CLI reads the window only when it starts, so a changed window used to wait
  until the session restarted for some other reason. The session now
  restarts once, before the next message, when nothing is running in it
  (no turn, question, compaction or background work); the reply notes it
  (*Restarted the session to apply the compaction window (Auto → 100k)*).
- **The installer no longer fails with `EACCES` on a Node.js from a
  distribution or NodeSource package.** There npm's global folder needs root,
  and the installer refuses to run as root, so the install could not succeed.
  It now installs the package into `~/.oar/npm` and puts the `oar` command
  into `~/.local/bin`.
- **Updates land in the install that is running.** `oar update` and the
  **Update** button ran whatever `npm` was first on `PATH` into npm's default
  global folder. They now run the npm of the Node.js that runs the relay, into
  the folder the package is installed in, so an install made with `--prefix`,
  a relay service without `npm` on its `PATH`, and a version manager pointing
  at another Node.js all update correctly.
- **Installs and updates work on npm 12.** npm 12 runs no install script it
  was not told to allow, so `better-sqlite3`, `koffi` and `cloudflared` were
  installed without their binaries and the relay did not start. `oar update`,
  the **Update** button and both installers now pass `--allow-scripts` for
  these three; for a manual `npm install -g` the README gives the flag.
- **The systemd user service finds your tools.** The unit `oar setup` writes
  now carries the `PATH` of the shell that ran it, plus `~/.local/bin` and the
  directory of its Node.js. A user service otherwise starts with systemd's
  bare `PATH`, on which the relay's sessions found neither the provider CLIs
  nor, with a version manager, `node` itself.

## [0.9.7] — 2026-10-03

Highlights: Claude Cloud chats (experimental, off by default) run Claude Code
in a sandbox at Anthropic on a GitHub repository; conversations can be
archived and have a context menu in the list; agents can start and use
sessions on the relay they run on; commits of Claude sessions say "Open
Agent Relay"; Check Usage opens at once.

### Added

- **Archive conversations, and a context menu in the list.** Every
  conversation row has an **Archive** button beside Delete (and the chat's
  `⋯` menu an **Archive conversation** entry). An archived chat leaves the
  list and its session worker is stopped; the 🗄 toggle at the top of the
  sidebar shows the archived chats, each with **Unarchive**. A Claude Cloud
  chat's cloud session is archived and unarchived at Anthropic with it. A
  message into an archived chat (an agent's, say) brings it back by itself;
  the composer of an archived chat says so instead of sending. A right-click
  on a row — a long press on a phone — opens a menu with Open, Edit title,
  Stop turn, Kill session, Archive/Unarchive and Delete.
- **Commits made from OAR say so.** Claude sessions now end their commit
  messages with `Co-authored-by: Open Agent Relay (<model>) <no-reply@oar.sh>`
  — the model's name in the parentheses, e.g. `Claude Fable 5.1` — and pull
  request bodies with `🤖 Generated with [Open Agent Relay](https://oar.sh)`,
  instead of Claude Code's own lines. Settings → Providers → Claude has the
  choice: **OAR** (the default), **vanilla** (Claude Code's own attribution)
  or **off** (none); a repo folder can override it from the 🧠 context modal
  of any of its Claude sessions. A change reaches running sessions with their
  next message. Claude Cloud chats follow the same setting: the sandbox gets
  it with the first message and again when it changes, and in OAR mode the
  `Claude-Session` link is left out of the commit as well. Other providers
  are not touched: their tools have no such setting.
- **Claude Cloud (experimental): chats that run in a sandbox at Anthropic.**
  A new provider, off by default. A Claude Cloud chat runs Claude Code in
  Anthropic's cloud, on its own clone of a GitHub repository instead of on
  the relay host. It is billed to the Claude account the host's Claude CLI
  is logged in to, and its results come back as branches the agent pushes.
  Switch it on in Settings → Providers → Claude Cloud and choose the cloud
  environment and a default model there; it needs the Claude CLI logged in
  with a claude.ai account on the relay host, GitHub connected to that
  account, and the Claude GitHub app allowed on the repository.
  - **New Chat** fills **Repository** and **Branch** from the folder you
    pick, offers the repositories the Claude GitHub app can reach (the ones
    used here before first) and the branches of the picked repository, lets
    you type both, and warns about commits that are not pushed, changes
    that are not committed and a repository the app cannot reach.
  - **In the chat** the reply streams in live, the agent's questions and
    permission prompts arrive as cards, **Stop** interrupts the turn, images
    can be attached, and the model can be changed between turns. A line
    above the composer links the session on claude.ai and every branch the
    agent pushed to its comparison on GitHub, and shows the cost so far.
  - **Turns** survive a restart of the worker or the relay without sending
    your message twice. A turn stays open while the agent's background work
    runs, a turn the session starts by itself (after long background work,
    or from a message sent on claude.ai) appears as a reply of its own, and
    a turn refused at the usage limit is paused until the reset like a
    local Claude turn.
  - **Commits** follow the relay's attribution setting (see above), and
    deleting or archiving the chat archives the cloud session.
  - **Not there:** relay modes, a reasoning effort, steering during a turn,
    files other than images and anything else from the relay host, and the
    relay's tools and previews inside the sandbox.
  - **Before you switch it on:** the provider uses the Claude CLI's stored
    login to call the Anthropic API endpoints the CLI itself uses. These
    are not a documented public API and may change. OAR only reads the
    token: it never stores or logs it and sends it nowhere but to
    Anthropic; when it has run out, OAR lets the CLI refresh it. While the
    provider is off the relay fetches nothing with that login, except for
    cloud chats you created before. See "Claude Cloud" in the README.
    `scripts/claude-cloud-live-check.mjs` checks a running relay's Claude
    Cloud end to end.
- **Check Usage: live Claude limits and a Claude Cloud card.** With Claude
  Cloud switched on, the Claude card reads the 5-hour, weekly and per-model
  limits live from the account when you open the modal, instead of showing
  the reading of your last Claude turn, and a limit that is getting close
  carries Anthropic's warning. The card also shows which product the week
  went to (Claude Code, chats and the others) and the organisation's prepaid
  credits. The new Claude Cloud card shows the account's cloud credit (used,
  left, and when it expires) and what the cloud chats on this relay have
  cost as Anthropic reports it, in total and for the chat you opened the
  modal from; a credit that is offered but not yet claimed is mentioned with
  a link. The limit-reset vouchers (full reset, 5-hour reset) stay
  claude.ai-only: no endpoint the CLI's login reaches carries them, so the
  card links to the usage page instead. With Claude Cloud off, the Claude
  card is what it was.
- **Agent sessions: an agent can hand parts of its task to other sessions on
  the same relay.** The `remote_relay` tool now also works on the relay the
  agent runs on: it starts sessions there, waits for them and reads their
  replies, and each one is an ordinary conversation in your list. Off by
  default; switch it on in Settings → Relays → Agent sessions (**Agents may
  start and use sessions on this relay**). No relay has to be paired. The
  first time the agent of a conversation starts a session, a card asks you
  once for that conversation. At most 4 sessions it started may be at work at
  the same time, a session that an agent created cannot start sessions
  itself, and an agent cannot prompt, stop or archive the conversation it
  runs in. A session can use any provider that is enabled on the relay
  (image chats excepted); a Claude Cloud chat is started with the new `repo`
  and `branch` arguments, and an agent on a paired relay can now start a
  cloud chat here the same way. Sessions an agent starts use this relay's
  accounts, show **via agent** with the title of the conversation they came
  from in the sidebar and the header (a click opens it), and are never
  archived automatically. The new
  **Longest wait per tool call** slider in the same place sets how long one
  call may wait for a reply: 10 minutes as before, up to 60; it applies to
  waits on paired relays too. See "Agent sessions" in the README.

### Changed

- **Check Usage opens at once.** The modal shows the reading it showed last
  time immediately and reads only the open tab's provider live (the card says
  "updating…" meanwhile), instead of fetching every provider and showing a
  spinner until the slowest answered. A tab you switch to is read live when
  its reading is older than a minute; **Refresh** reads the open tab only.
  The relay keeps the last live answer of every provider, so the other cards
  stay filled (`GET /api/usage?providers=…`).
- **Windows: the relay no longer stops while it reads the process list.**
  Before every launch, every kill and every check of a worker that went
  quiet, the relay reads the list of all processes through PowerShell. It
  did so synchronously: half a second to a second and a half on an idle
  machine, several seconds under load, during which the relay answered
  nothing — under CI load that was enough for the tunnel to report 502 for
  the whole relay. The list is now read off the relay's thread; callers that
  ask at the same time share one read, and a read is reused for 1.5 s. A
  worker that went quiet is checked by its pid first and by the list last.
  `GET /api/status` → `sessionWorker.processList` shows when the list was
  last read, how long it took and whether it failed; a read slower than two
  seconds is logged. A kill or a workspace relaunch that cannot read the
  list answers 409 with the reason instead of failing with 500 or stopping
  blind.

### Fixed

- **A reply that names an error code is a reply.** A reply a session
  worker published was read as a failed turn when its one paragraph led up
  to "Error code: relay.…" — a short report on a test that had failed with
  that code, for instance. Workers always send the failure as a record, so
  their replies are no longer read for one; the page's fix buttons under a
  failure follow the same rule and no longer appear under a reply that
  mentions a code in a quotation, a code span, a table or a list.
- **Two prices in one paragraph were shown as a formula.** In a reply such
  as `this run cost $4.20, the earlier one $3.80`, everything between the
  two dollar signs was rendered as maths. A dollar sign now starts a formula
  only when it is written the way inline maths is: no space after the
  opening sign, no space before the closing one, and no digit right after
  it. Prices stay text; `$x^2$` is still maths. A wide inline formula also
  no longer makes the whole message scroll sideways: it stays inside the
  bubble and scrolls within itself.

- **Windows: no worker could start once an agent had run a command with an
  arrow or a bullet in it.** Before every launch the relay reads the list of
  all processes through PowerShell. Under the console's OEM code page
  PowerShell wrote characters such as `→` and `•` as control bytes, the list
  stopped being valid JSON, and every launch on the relay failed: each session
  you wrote to turned yellow after six tries and stayed so, for every
  provider, until the relay was restarted. The list is now written as UTF-8, a
  control byte that still gets through is tolerated, a list the relay cannot
  read no longer stops a launch, and a session whose launches were exhausted
  is tried once more every minute instead of waiting for a restart.
- **A session whose worker cannot be started now says so.** Until now such a
  session showed a yellow dot and nothing else. The relay now writes one note
  into the conversation — why the worker could not be started, in one
  sentence plus the cause — and keeps that same note up to date: it tries
  again every minute for ten minutes, then stops and the note gets a
  **Retry** button for once the cause is fixed; when the worker starts, the
  note says so. Your message stays queued the whole time, and a queued
  restart of the relay no longer waits for a message the relay has stopped
  trying to deliver.
- **The Claude usage card showed extra-usage credits 100 times too high.**
  Claude reports these amounts in the currency's minor units (cents), and
  the card showed them as dollars: 12.50 used of a 50.00 limit read as 1250
  of 5000. The percentage was right.

## [0.9.6] — 2026-09-29

Highlights: a Claude turn pauses at the usage limit and carries on after the
reset, a command that prints nothing no longer fails its turn, and agents on
paired relays can work with each other for a whole session.

### Added

- The relay keeps a copy of its console in `relay-console.log` in its log
  folder (`server/logs` unless you moved it), with a time stamp per line. The
  file is rotated at 5 MB and three older copies are kept. The relay's token is
  never written to it. Set `OAR_NO_CONSOLE_LOG=1` to switch it off.
- **Claude usage limit:** a Claude turn that runs into the subscription's
  usage limit is paused instead of failed. Your message closes with a note,
  the relay queues a message of its own ("continue where you left off") and
  sends it a minute after the limit resets. A banner above the composer says
  when, with **Resume now** and **Cancel**. The pause survives a relay
  restart. A reset more than six hours away (a weekly limit) waits for you to
  resume it.
- A banner warns in Claude conversations when the usage passes 90 % of a
  limit, with the time of the reset, and can be hidden until the next one.

### Changed

- **Remote relays:** agents on paired relays can now work with each other for
  a whole session. A relay you mentioned stays in reach whatever prompts arrive
  later, and a relay whose agent wrote to a conversation is open to it, so the
  agent that was asked can answer, ask back or report later. Until now a prompt
  from another relay's agent took the tool away for the rest of the turn, also
  in a turn you had started yourself. A prompt that crossed two relays is still
  not passed on to a third relay you did not unlock; reading and waiting are no
  longer limited. After 30 prompts to other relays' agents without a message
  from you, the next one asks you first.
- Subagents are folded to their header inside the running turn, so a turn with
  many of them stays short to scroll. The header says how many steps the
  subagent has taken and shows the latest one, as far as there is room. A tap
  on the header unfolds a subagent and folds it again; what you chose by hand
  stays. The Stop button of a finished subagent is gone.
- **Copilot, Cursor, Grok:** how long a turn may stay quiet now depends on what
  the agent is doing: 2 minutes with nothing in flight, 5 minutes during a model
  request, 30 minutes while a tool runs. Until now every silence of 2 minutes
  failed the turn, including a command that simply printed nothing. The failure
  note says how long the silence was and what was running. The three windows can
  be set with `OAR_TURN_STALL_IDLE_MS`, `OAR_TURN_STALL_MODEL_MS` and
  `OAR_TURN_STALL_TOOL_MS`.
- **Copilot:** a turn kept past 2 minutes of silence is checked: a runtime that
  no longer answers fails the turn at once. The watchdog also covers the start of
  a session, where a runtime that did not answer used to hold the message without
  any failure, and a Stop during that start now takes effect at once.
- **Cursor:** a stalled run is cancelled, so the next message does not wait for
  it.
- A plan board is part of the reply it belongs to: its content and its buttons
  are shown inside the agent's reply bubble (inside the running turn's bubble
  until the reply is there) instead of on a card of their own at the end of the
  transcript. When the reply already is the plan, the plan is shown once, with
  the buttons below it. After you chose, the plan stays and the bubble says
  what was chosen.
- The choice on a plan board also sets the mode of the session: after
  "Implement in autopilot" the composer says Autopilot, after "Stop here and
  prompt myself" it says Agent, and the next message carries the work on. The
  session used to stay in Plan, so the next message planned again. "Stop here"
  leaves the mode as it is.

### Fixed

- A session worker that was idle and whose process has ended (stopped from
  outside, or crashed between turns) is no longer listed as ready with its old
  process id. The next message started a new worker before as well; the list
  now says what is there, about a minute and a half after the process ended.
- A reply that quotes or describes a failure note (an agent reporting on a
  failed test, for example) is no longer taken for a failure itself. The relay
  cut such a reply off at the quoted error code, put its own advice behind it
  and stored the turn as failed. Where a failure is known from its text alone,
  that text is now kept whole.
- A single `~` in a reply ("about", as in "~35 s … ~7 min") no longer strikes
  out the text up to the next one. Strikethrough needs two tildes on each side:
  `~~text~~`. The page now names the version of its Markdown library (15.0.12,
  the one it was served until now) instead of taking whatever the CDN hands out.
- **Copilot:** a command the agent had started no longer runs on after its
  runtime is gone. When the runtime died or was killed in the middle of a turn,
  the turn failed as it should, but the command kept running with nobody left
  to read its result. The relay now stops what such a runtime leaves behind
  (first gently, then by force), and the failure note says that a command that
  was still running is being stopped, as far as that is known at that moment:
  the note comes at once and does not wait for the list of processes. A command
  the agent started to outlive the session (`detach`) is left alone, and so are
  the commands of a runtime that shuts down in good order.
- **Grok:** a quiet-turn window that is set for the model request or for a tool
  is kept when the shared watchdog is switched off by the environment, and the
  watchdog looks often enough for the shortest window that is set.
- **Windows:** stopping or deleting a session could end the worker of another
  session as well. Windows hands the process id of an ended process out again,
  and a worker whose creator was long gone could so look like a child of the
  session that was being stopped. A process older than its parent is no longer
  taken for its child, and the worker of another session never is.
- **Copilot:** a message sent while a command is running no longer cuts the
  command short. It waits until the running tool call has ended and is steered
  in then; the composer reads "Queue" for as long. Sent at once, the message
  made the runtime push the command to the background: the turn ended early
  with the answer to the new message alone, or failed with "No response was
  returned", and the command's result arrived later in a turn of its own.
- A plan board's action ("Implement in autopilot" and the like) queues its
  follow-up again. It failed with an error and left the board marked as acted
  on, without the message that carries the plan out.
- A finished subagent no longer turns back to "Running" in the running turn
  when another line of activity arrives or the page reloads.
- **Previews:** the first page load after a dev server was restarted no longer
  ends in "The upstream connection failed: ECONNRESET". The preview lane keeps
  its connections to the dev server, and the one it had kept was closed by the
  restart. A request without a body is now sent once more on a connection of
  its own: it reaches the restarted server, or the page says that nothing is
  listening on the port.
- Links in the file viewer and in plan boards have a colour that can be read in
  dark mode; they used the browser's default blue.
- A question or approval card no longer answers itself when the relay is
  briefly unreachable, for example while it restarts. One failed check used to
  end the wait: the agent was told to use its own judgement, or the approval
  was refused, while the card stayed on screen. The wait now lasts through the
  outage, for every provider.
- **Copilot:** a turn that fails is reported at once. The failure used to wait
  for the runtime to finish stopping, which took three minutes on a runtime that
  had stopped answering; stopping it is now bounded, and the next message waits
  for it before a new runtime starts.
- **Copilot:** a failed turn keeps what the agent had written, above the failure
  note. The note says how many tool calls ran and that their changes are still in
  place, and it no longer advises restarting the relay. A message steered into
  the failed turn gets a short marker with Resend instead of a second copy of
  the failure.
- **Copilot:** a slow relay no longer makes a busy runtime look silent.
- **Copilot:** a reply the relay could not take (it was restarting, the
  connection was reset) is offered again for up to five minutes. One failed
  attempt used to put the message back in the queue, which threw the finished
  answer away and ran the prompt a second time. A reply that cannot be saved at
  all ends as a failure that says so, and nothing is run twice.
- **Copilot:** what the agent does by itself after a background task (a
  continuation) is kept while the relay restarts. Its row was given up after
  about a second, and the whole reply with it.
- **Copilot:** a relay that accepts live output and does not answer no longer
  holds the turn: a live update waits 10 seconds at most, and after one that
  ran out, live updates are skipped for 30 seconds. Tool lines skipped then are
  missing from the transcript; the reply is not affected.
- **Copilot:** Stop works on a turn that is stuck. A runtime that does not
  answer the Stop within 10 seconds is ended with the turn, and a turn the user
  stopped ends as stopped even when the runtime died or went silent after it.
- **Copilot:** a runtime that exits, or stops answering, while the agent works
  by itself after a background task is cleared away; the next message used to
  fail on it. A lost connection during a model change is reported as that, not
  as "pick another model".
- **Copilot:** a failed turn tells its failure once. A message sent into the
  turn that the agent had not started on gets the short marker with Resend,
  like one it had taken in.
- **Copilot:** background agents and shells are no longer closed with the
  runtime because its list of them could not be read.
- **Stop button:** Stop keeps working for a message that waits on a question
  card while the agent starts and finishes other work, and for a second message
  stopped while the same turn goes on. It used to do nothing in both cases.
- **Copilot:** a turn the runtime itself ended with an error no longer tells
  you to restart the relay. The worker starts a fresh runtime by itself; a
  restart repairs nothing and costs every other running session.
- The note under a failed turn no longer advises restarting the relay: a restart
  repairs nothing there and interrupts every other running session. It now says
  to send the message again and to include the error code in a report.
- **Claude:** a turn the Claude account refuses (billing, an expired sign-in,
  access the organisation has switched off) says to check the account or to sign
  in again in Settings → Providers → Claude, with a button that opens the panel,
  instead of "Retry the message". Its error code names the failure, for example
  `relay.claude-billing-error`; it used to read `relay.claude-success`.

## [0.9.5] — 2026-09-27

Highlights: a Claude reply on the wrong row no longer blocks the conversation,
workers on Windows write a log, and agents can set the effort of a session on
another relay.

### Added

- **Remote relays**: an agent can set the reasoning effort of a session it starts or
  prompts on another relay (`effort` on `create_session` and `send`), and `relay_info`
  lists the efforts each model there takes.

### Changed

- Session workers on Windows now write the same `worker-<session>.log` as on
  Linux, in the relay's log directory; the console window keeps showing the
  output.

### Fixed

- **Remote relays:** waiting for a remote agent's reply no longer stops at an
  interim answer ("still waiting for …") while the agent goes on in a turn of
  its own without a background task, for example while its subagents work.
- A Claude reply published as a *background continuation* instead of under
  your message no longer blocks the conversation for up to 5 minutes: after
  about 45 seconds of silence your message closes with a small muted note
  naming that reply, and the next message runs normally. The note sends no
  second notification, and an agent on a paired relay receives the reply
  itself, not the note. A stray re-init of the Claude CLI between turns no
  longer sends the reply there in the first place.

## [0.9.4] — 2026-09-27

Highlights: remote relays (pair OAR relays and let an agent on one work on the
other), follow toggles for the running reply, and a Suspend host that waits for
agents, background tasks and CI to finish.

### Added

- **Remote relays**: pair OAR relays in **Settings → Relays** by pasting the other
  relay's web address; the pairing works both ways. Agents of every provider get a
  `remote_relay` tool to list and read the other relay's sessions, prompt one, start
  a new one, wait for its reply and relay its questions to you. A relay unlocks in a
  conversation only once you mention it (`@` picks it from a list). Per relay, agents
  may read, prompt or do everything; in ask and plan mode each write action asks you
  first. The receiving relay marks such messages with a **↗ from …** badge. Tokens
  stay on the relay; agents never see them.
- **OAR MCP server** (`server/mcp/oar-mcp-server.mjs`): Grok and the Copilot
  extension engine now get the `preview` and `remote_relay` tools as real tools
  instead of instruction text.
- **Follow the live reply**: three toggles in the running reply's header keep
  its thoughts, its answer or its tool list pinned just above the composer as
  the reply grows. Scrolling the transcript by hand turns it off; typing in the
  composer does not. The choice is remembered per conversation until the page
  reloads.
- A queued relay restart shows a banner on every client, with a **Cancel**
  button (a new localhost-only cancel endpoint behind it).

### Changed

- **Suspend host waits for the work to finish.** Instead of sleeping the
  machine at once, the relay queues the suspend and fires it after 2 minutes
  with nothing active: no queued, running or parked turn, no background task of
  a live worker, and no open GitHub Actions run in a busy conversation's
  repository (read through `gh`; a repository whose state cannot be read blocks
  for 15 minutes, then is ignored). With nothing running at confirm time it
  fires after a 30-second countdown. The confirmation lists what is still
  active, every client shows a banner with the blockers or the countdown and a
  **Cancel** button, and a push notification reports the suspend, or its drop
  when the relay restarts. Suspend remains Windows-only;
  `OAR_HOST_SUSPEND_DRY_RUN=1` logs instead of suspending.
- **Stop** asks for confirmation before cancelling the running turn.
- The **Install app name** setting is now called **Relay name**. Your value is
  kept. It still labels the installed app, and it is the name paired relays
  know this relay by; when it is empty, paired relays see the machine's
  hostname.
- Dependency updates clear all five `npm audit` findings, one of them rated
  high: express 4.22.3, body-parser 1.20.8, qs 6.16.0, fast-uri 3.1.8 and
  hono 4.13.9. All were inside the declared ranges, so `package.json` is
  unchanged; a git checkout gets them with `npm ci`.

### Fixed

- Switching the Claude model in a conversation that already had replies no
  longer strands the next message. The reply to the message that carried the
  switch landed on a *continuation* row while the message itself stayed
  processing, and every later message waited behind it for up to 5 minutes, or
  until the session was killed.
- **Requests on an idle connection are no longer reset.** The relay closed a
  kept-alive connection after 5 seconds without traffic, so a request sent on
  it a moment later could be reset before the relay read a byte. Behind a
  reverse proxy or tunnel that pools its connections this showed up as an
  occasional 502, and a send was not repeated. Idle connections now stay open
  for 65 seconds.
- After a send, the transcript stays at the newest message when the composer
  grows (a session note or a warning banner appearing under it). It used to
  slip up until the draft was saved.

## [0.9.3] — 2026-09-27

Highlights: mid-turn steering on Claude and Copilot, Copilot background tasks on
par with Claude's, multi-select question cards, drafts that stay safe across
devices, and a sidebar title filter.

### Added

- **Mid-turn steering** for Claude conversations: messages sent while a turn is
  running are pushed into the live turn (any number of them — Claude Code
  parity) instead of queueing behind it. Folded messages settle with a compact
  *merged* marker; a message the CLI answers on its own turn gets its real
  reply as before.
- A **conversation title filter** above the sidebar list. Case-insensitive,
  clears with × or Escape, and automatically loads older pages while active so
  it searches every conversation, not just the loaded ones.
- **Resend** on a steered message that was cut off by **Stop**: the marker
  reads *Stopped with the turn — not answered* and one tap sends the original
  text and attachments again. Each original can be resent once (again only if
  that Resend was cancelled or failed), and the button reads **Resent** on
  every device and after reloads.
- The running reply's **Stop** header stays pinned at the top of the chat
  while a long reply scrolls, so it is always in reach on a phone.
- Background subagents in the task panel show the **model they actually run
  on** (e.g. *Opus 5.5*) beside their kind pill, and the **command they are
  running right now** with its tool emoji (e.g. *🔧 Tool (Bash): npm test*),
  cropped to the row — instead of *using Bash · opus*.
- **Mid-turn steering for Copilot conversations** (SDK engine, hosted and
  BYOK alike, every Copilot model): a message sent while a turn runs is
  pushed into the live turn. The runtime folds it in at the next tool boundary
  (the message settles with the same *merged* marker as on Claude, and the
  reply continues in the running bubble) or, when the model is mid-sentence,
  answers it right after on its own bubble. The composer reads **Steer** for
  these conversations; while a question card, approval, elicitation or a
  compaction is open it reads **Queue** and the message waits in the queue,
  cancellable, then steers in one round-trip after the answer. **Stop** now
  ends only the reply — background agents the turn started keep running under
  their own Stop — and messages pushed just before the Stop settle as *Stopped
  with the turn — not answered* with **Resend**, exactly as on Claude.
- Messages steered into a running turn (Claude and Copilot) carry a short
  hidden note telling the model to handle them in addition to the request it
  is working on. In testing, a model that received a steer before its first
  output answered only the new message and dropped the original request.
- The newest message you steered into a running Copilot turn keeps its
  **Cancel** until the runtime picks it up: cancelling pulls it back out of the
  runtime, so it is never answered. (Copilot's queue can only give back its
  newest waiting message, so older ones lose Cancel once pushed, as on Claude.)
- **Background tasks for Copilot conversations** now match Claude's: background
  agents the model spawns and detached shells appear in the task panel as they
  run, with the agent's kind, the model it runs on, the command it is running
  right now, its token count and a **Stop** that works (the runtime's task
  registry). A reply no longer waits for a background agent to finish; the
  agent's result arrives afterwards as its own *continuation* reply, and the
  relay's *Background task timeout* slider now governs Copilot tasks too
  (expiry stops them instead of silently forgetting them).
- **Multi-select question cards.** A question that allows several answers
  renders checkmarks instead of one-shot buttons, plus one **Reply with
  selection** button; the reply lists every ticked choice and whatever you
  typed in addition. Previously the first click answered the whole card.
  Claude cards follow Claude's own `multiSelect` flag. Copilot models get the
  relay's own `ask_user` tool, which adds a `multi_select` field to the
  runtime's (the built-in has no way to say "pick several"); a question worded
  "select all that apply" counts too, and every Copilot choice card has a
  **Select several** switch for the cases a model forgets to flag.

### Changed

- Copilot replies settle when the main agent goes idle rather than when the
  whole session does, so a background agent the turn spawned no longer keeps
  the reply's bubble spinning for as long as it runs; the agent's own
  follow-up arrives as a *continuation* reply, as on Claude. A background agent
  that asks a question, or in ask mode asks to run something, after the reply
  settled gets its card on a row of its own; approvals follow the
  conversation's current mode, not the one the session started in. A
  follow-up turn that ends with nothing to show (no text, and no activity
  beyond the background agent's own bookkeeping, such as its granted
  permissions) no longer leaves an empty "completed without a text reply"
  row. Messages
  are sent to the Copilot runtime as `immediate` throughout — the only mode
  that never strands a message behind background work.

- The background task panel scrolls when it holds more tasks than fit,
  instead of growing past the window — in phone landscape too, where the
  composer now always stays on screen.
- The **Background task timeout** setting defaults to **4 hours** instead of
  no limit, for Claude and Copilot alike: long-running work still finishes,
  but a forgotten shell or agent no longer keeps its session alive forever.
  A value you already chose (including *No limit*) is kept.
- Rotating a phone to landscape keeps the portrait text size instead of
  jumping to the larger desktop size, and opening the on-screen keyboard
  no longer shrinks it.
- Rotating a phone (or resizing the window, or opening the keyboard) keeps
  your place in the transcript: a reader at the end stays at the end, and
  mid-history the same message stays at the top of the screen. Previously
  the reflow left you screens above where you were, usually further back.
  A question card's reply box you are typing in stays in view when the
  keyboard opens.

- The composer's send button no longer turns into **Stop** while a turn runs.
  It reads **Steer** when a Claude turn is live and text is drafted, and stays
  disabled on an empty composer. While steering is held (open question card or
  plan approval, compaction) it stays enabled and reads **Queue**, with the
  reason in its tooltip: the message waits as an ordinary pending bubble (with
  **Cancel**) and steers into the turn once the card is answered or the
  compaction ends. Stopping lives where the work is: the running reply's bubble
  carries **Stop**, and queued messages carry **Cancel** until they are picked
  up. The label follows the worker within about a second, including right
  after a worker starts or the relay restarts.
- Queued messages are claimed strictly in send order, including messages that
  went through a delivery retry. Previously a retried message could starve
  behind newer ones for minutes in an active conversation, or run after them
  so replies arrived out of order.
- `@anthropic-ai/claude-agent-sdk` 0.3.283 (bundled Claude Code 2.1.283),
  which makes **Claude Opus 5.5** (`claude-opus-5-5`, plus its 1M-context
  variant) discoverable. Model discovery runs the SDK's bundled CLI, so
  `claude update` alone never surfaces a new Claude model.
- `@github/copilot-sdk` 1.0.14: typed message provenance (human vs. system vs.
  agent senders), a `fast` auto-routing tier, a `managedSettings.clearCache`
  RPC, and streaming-throughput fixes.
- `@cursor/sdk` 1.0.32 (additive API changes only).
- The npm package no longer ships test fixtures and test harnesses.
- The README is reorganized around installing and using OAR; relay internals
  and development notes moved to DEVELOPING.md.

### Fixed

- **Deleting a conversation no longer leaves its session running.** Its
  worker used to keep running (about 40 MB each, holding its workspace
  folder) until the relay restarted, and Claude and Copilot SDK
  conversations never had their CLI session removed. Delete now stops the
  worker first, removes the CLI session (Copilot through the SDK, Claude by
  deleting that session's transcript) and the conversation at once. A
  Copilot session the relay only imported from the host, and never ran, is
  hidden instead: its CLI session stays, and no process is stopped for it. A
  conversation that is still working, with a running turn or live background
  tasks, is not deleted: the sidebar says why, so you can stop it first (a task
  without a Stop button: use **Kill session**). A worker that a failed turn
  marked as errored counts as working for as long as its process runs.
- A message starting with "/" (other than the relay's own `/compact` and
  `/preview`) that reached a Claude conversation between turns ran as a Claude
  CLI command instead: Claude never saw the text, and the next reply was
  pinned to that message. It now reaches Claude as the text you typed, as the
  composer's "send again to send as text" promises.
- A Copilot turn that ended in `task_complete` after streaming a fragment
  published the fragment as its final reply; the completion summary now takes
  precedence in the saved reply too, not only in the live stream.
- A background subagent's own events could open a spurious *continuation*
  reply after the Copilot turn that spawned it had settled, and its
  session-level model notice could confuse a pending model switch.
- Switching the model, mode or effort between turns no longer strands the
  next message: the Claude CLI re-initialises after such a change, and the
  worker took that for a turn it opened on its own, so the reply landed on
  a *continuation* row while the message itself stayed processing with an
  empty Stop bubble (until the session was killed). A background task's reply
  that arrives during such a switch still gets its own row instead of
  trading places with the message's reply.
- A steered message could wedge its conversation indefinitely when a
  long-running (or hung) background task was alive: the merge settle waited for
  a full idle that never came, keeping every later message stuck behind it.
  Background tasks no longer block the settle; delivery watchdogs share the
  same rule.
- **Drafts no longer get overwritten across devices.** The draft version check
  never actually ran, so an idle device re-saved its stale (usually empty)
  composer over another device's draft every few seconds. Saves are now
  version-checked and happen only on real edits; a device you are not typing
  on picks up the other's draft, and when two devices edit at once the newest
  keystroke wins and the other text is offered back with **Restore** (and
  **Undo**).
- Other ways to lose a draft are fixed too: text typed or attachments added
  while a send was in flight, switching conversations mid-send or before the
  next draft loaded, reopening the open conversation (which dropped its draft
  attachments), a failed send overwriting what was typed meanwhile, and drafts
  over 20,000 characters re-saving in a loop (the saved part is now cut
  cleanly, and the composer says the rest is not saved).
- A steered message could run twice: Claude had already answered it, but the
  relay's recovery (or a worker crash or restart) delivered it again. Steered
  messages are now handled at most once: if the outcome cannot be recorded, the
  message ends with an error telling you to check the reply above rather than
  being run again.
- A message sent while a question card was open or the conversation was
  compacting could stall for many seconds, or be pushed past the open card.
  Question cards are never bypassed or dropped by steering: such messages wait
  and steer in once the card is answered.
- **Stop now really stops** when steered messages were already pushed into the
  turn. The Claude CLI otherwise opened a follow-up turn for them that re-ran
  the stopped tool call; those messages now show *Stopped with the turn — not
  answered* with **Resend** instead of claiming they were handled. A stopped
  message is also no longer re-run if its worker dies right after the Stop.
- After a reload, a message sent after a folded steer is no longer styled as
  steered with its reply merged into the previous turn, and older replies stay
  anchored under their own messages.
- The live reply bubble no longer carries over into another conversation or
  drops below later steered messages, and the live bubble and **Stop** follow
  the turn that is actually producing output. A finished background task's
  answer is no longer lost when a queued message takes over the turn.
- A screenshot-only send no longer vanishes from the transcript before its
  message lands.
- Sidebar filter: keeps searching older pages while the list is busy loading,
  matches accented titles regardless of how they were typed, no longer zooms
  the page on iOS, and announces the match count once to screen readers
  (saying when only loaded conversations were searched).
- A background agent's failure no longer vanishes: a Copilot follow-up turn
  that carries the failure line, but has nothing else to show, keeps its row.
- The **Background task timeout** slider no longer reads *No limit* while the
  settings load; it starts at the 4-hour default.
- Settings calls the SDK engine the Copilot default (it still read
  *experimental*, with Extension as *current*), and the background task
  timeout help names Copilot's background agents and shells.
- `oar` probed a different port than the one it started the relay on when the
  config's `port` was not 3333 or differed from `--port`, then killed the relay
  it had just started after 20 seconds. It now uses one port: `--port` for that
  run, else the config's. `--help` no longer lists `--token`, which the
  launcher never read.
- Concurrent conversation deletes could start extra Copilot runtimes that were
  never shut down.
- Question cards said *Copilot question* in every conversation; they now name
  the runtime that asks (Claude, Copilot, Cursor, OpenAI).

## [0.9.2] — 2026-09-13

### Added

- **Opt-in self-update**: a settings toggle for automatic update checks (off by
  default; the relay never contacts oar.sh unless you opt in), plus a manual
  check button. `OAR_NO_UPDATE_CHECK=1` disables even manual checks.
- Agents can embed **images, video and audio inline** in replies by bare
  absolute path, on every provider. Clicking an embedded image opens the file
  viewer with zoom, download and copy.
- **Screenshot annotations**: mark up uploaded screenshots with highlighter
  strokes before (or after) sending; the original upload is never modified.
- A **Features** settings tab; feature flags now live in the database (the
  `config.json` `features` key is migrated once and removed; env vars still win).
- Windows **system-startup autostart** mode (a boot-triggered scheduled task,
  one UAC confirmation) alongside the existing at-sign-in mode.
- `config.json` can carry the data directory.

### Changed

- New Copilot conversations default to the **SDK engine** when the relay can
  run it, falling back to the CLI extension otherwise; an explicitly stored
  setting always wins.
- The Copilot model catalog shows each model's real reasoning efforts and
  context window, in a canonical order.
- Model labels are compact enough for phone composers (`Fable 5.1`,
  `Haiku 4.5`), and the composer placeholder names the selected model's family.
- Claude models stay in the picker when Anthropic rotates the advertised
  lineup; `@anthropic-ai/claude-agent-sdk` 0.3.261 (Fable 5.1 model floor).
- Global installs run from the OAR state root, so self-update can replace the
  package directory on Windows.
- Transient relay notices render as an opaque toast instead of bleeding
  through modals.

### Fixed

- A custom PWA app name no longer reverts on Android: the relay serves it in
  the manifest instead of a browser-local override.
- Queue writes are fenced to one processing attempt, so a superseded delivery
  can no longer overwrite a settled message.
- Live-bubble rendering: cross-conversation teardown, muted streams after
  enqueue, a live-poll deadlock and anchor theft.
- A queued send's own text no longer reappears in the composer.
- Copilot turns ending in a bare `task_complete` tool call show the real
  summary instead of a cut-off fragment; detached Copilot shells appear as
  background-task cards.
- Copilot worker and server-side session ownership hardening (continuations,
  questions, shutdown, rekeying, worker kill verification).

## [0.9.1] — 2026-09-02

### Fixed

- The globally installed `oar` command silently did nothing: npm's bin symlink
  names `argv[1]` plain `oar`, which the `oar.js` entrypoint check never
  matched. The guard now resolves real paths (and ships the executable bit).

## [0.9.0] — 2026-09-02

### Changed

- **The project is now OAR — Open Agent Relay** (`@oar-sh/oar`, binary `oar`,
  home at [oar.sh](https://oar.sh)). It began life as `copilot-remote` and has
  long outgrown the name: one relay now drives Copilot (CLI extension or SDK
  engine), Claude (Agent SDK), Cursor, Grok, and OpenAI BYOK.
- Global installs keep their state in `~/.oar` (`%APPDATA%\oar` on Windows) so
  `npm i -g` updates can never touch the database. Existing state from a git
  checkout or the legacy managed config dir is migrated in once, copy-never-move,
  with WAL checkpointing and integrity verification; the old tree is left behind
  as the rollback path. Git checkouts keep their repo-local layout unchanged.
- The published npm package now contains only the runtime (an explicit `files`
  allowlist); tests, docs, and screenshots stay in the repo.

### Added

- `oar --migrate-from <old-checkout>` imports relay state from a pre-rename
  checkout into `~/.oar`.
