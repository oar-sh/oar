# SDK Feature Tracker

Updated: 2026-12-03
Scope: `server/` + `server/claude-worker/` + `server/claude-cloud-worker/` + `shared/claude-cloud/` + `server/copilot-worker/`

The relay is multi-provider. Each provider's SDK surface is tracked in its own file; capabilities
that live in the relay itself (and apply to every provider) are tracked here.

| Provider | Runtime | Tracker |
| -------- | ------- | ------- |
| **Copilot** | `@github/copilot-sdk` (the SDK that comes with the Copilot CLI), driven headlessly by a per-conversation Node worker in `server/copilot-worker/` — *the only Copilot engine since 2026-11-14* | [copilot-sdk-worker.md](copilot-sdk-worker.md) |
| **Copilot (relay side)** | The same SDK in the relay itself (history import, session delete, model discovery) | [copilot-sdk.md](copilot-sdk.md) |
| **OpenAI (BYOK)** | Rides the Copilot worker via `COPILOT_PROVIDER_*` env vars (base URL from the OpenAI settings); image conversations call the OpenAI Images API directly from the relay, outside the SDK turn path | covered by [copilot-sdk.md](copilot-sdk.md), [copilot-sdk-worker.md](copilot-sdk-worker.md#byok-openai-compatible) + the core rows below |
| **Claude** | `@anthropic-ai/claude-agent-sdk` in `server/claude-worker/` | [claude-sdk.md](claude-sdk.md) |
| **Claude Cloud** | Claude Code cloud sessions (a sandbox at Anthropic on a clone of a GitHub repository), driven over the session API the Claude CLI itself uses by `server/claude-cloud-worker/` + `shared/claude-cloud/` — no SDK, no local agent; *not a documented public API, off by default* | [claude-cloud.md](claude-cloud.md) |
| **Cursor** | `@cursor/sdk` in `server/cursor-worker/` — *implemented, pending live validation* | [cursor-sdk.md](cursor-sdk.md) |
| **Grok** | Grok CLI ACP (`grok agent stdio`) in `server/grok-worker/` — host login, no npm agent SDK | [grok-sdk.md](grok-sdk.md) |
| **DeepSeek** | `@anthropic-ai/claude-agent-sdk` through `server/deepseek-worker/`: the Claude worker's runner with a backend that points Claude Code at DeepSeek's Anthropic-compatible API | [deepseek.md](deepseek.md) |
| **Claude API** | `@anthropic-ai/claude-agent-sdk` through `server/claude-api-worker/`: the Claude worker's runner with a backend that runs Claude Code on an API key from the Claude Console; a Claude chat can switch between the subscription and the key | [claude-api.md](claude-api.md) |

> **Evidence style:** rows cite files and exported symbols, not line ranges. Line numbers in this
> document went stale silently and ended up pointing at unrelated code; symbol names survive edits
> and fail loudly when they don't.

Status legend: **Implemented** | **Partial** | **Not implemented**

## Provider capability matrix

The relay-facing contract a provider worker must deliver. This doubles as the implementation
checklist for a new provider (details per column in the per-SDK files).

| Relay capability | Copilot | Claude | Cursor | Grok | Claude Cloud | DeepSeek |
| ---------------- | ------- | ------ | ------ | ---- | ------------ | -------- |
| Turn execution + live reply streaming | Implemented | Implemented | Implemented (`run.stream()` + `onDelta` merged) | Implemented (ACP `session/update`) | Implemented (the session's SSE event stream; text arrives one complete block at a time, no partial frames) | Implemented (the Claude runner; Claude Code against DeepSeek's Anthropic-compatible API) |
| Thought / reasoning streaming | Implemented | Implemented | Implemented (`thinking-delta` / `thinking` events) | Implemented | Implemented (complete `thinking` blocks) | Implemented (DeepSeek's thinking blocks) |
| Stop (whole turn) | Implemented | Implemented | Implemented (`run.cancel()` + abort-signal race) | Implemented (`session/cancel`) | Implemented (`interrupt` control request; the turn ends locally when no `result` follows within 30 s) | Implemented (as Claude) |
| Mid-turn steering (message into the live turn) | Implemented (2026-09-25, Claude parity: `immediate` sends, folded/own-run settle by `user.message.delivery`, question/compaction holds hand back `steering-held`, targeted Stop via `interruptMainTurn`, un-steer of queued-lane rows; see [copilot-sdk-worker.md](copilot-sdk-worker.md)) | Implemented — **unbounded per turn** ([claude-sdk.md](claude-sdk.md)); composer says "Steer", stopping lives on the bubbles | Not implemented (messages queue behind the turn) | Not implemented (messages queue behind the turn) | Not implemented (single-flight delivery; messages queue behind the turn) | Implemented (as Claude) |
| Targeted subagent abort | Partial (capability-probed) | Implemented for backgrounded subagents (`stopTask` via the task↔tool_use_id map, 2026-08-16); in-turn subagents remain whole-turn Stop | Not implemented (SDK gap; button pins "Stop unavailable") | Not implemented (protocol gap) | Not implemented (whole-turn Stop only) | As Claude (backgrounded subagents only) |
| Question cards (ask user) | Implemented (`onUserInputRequest`) | Implemented (`AskUserQuestion` via `canUseTool`; between-turn background-agent questions ride a continuation turn) | Implemented (`ask_user` custom tool; 10/10 live compliance) | Not implemented — **protocol gap**: ACP has no free-form ask-user surface (only `session/request_permission`, which the relay auto-approves) | Implemented (`can_use_tool` control request: `AskUserQuestion` cards, an Allow / Deny card for any other tool; answered with a `control_response` event) | Implemented (as Claude) |
| Structured multi-field forms | Implemented (`onElicitationRequest`) | n/a (single-question cards only) | n/a | n/a | n/a | n/a |
| Plan boards (`plan_ready`; every provider offers **Approve plan**, **Implement in autopilot**, **Stop here and prompt myself**, **Stop here**, with the same follow-ups, see [server/README.md](../../server/README.md#relay-mode-selection)) | Implemented (tool detection + text fallback) | Implemented (`ExitPlanMode` + text fallback) | Implemented (text fallback only) | Implemented (text fallback only) | Not applicable (no relay modes) | Implemented (`ExitPlanMode` + text fallback) |
| Subagent lifecycle bubbles | Implemented (SDK lifecycle events) | Implemented (inferred from tool blocks) | Implemented **with text/thinking attribution** via `tool-call-delta` nested frames (live-verified 2026-08-16) | Implemented (title/name-shaped detection; lifecycle chips) | Implemented (inferred from tool blocks; thoughts and activity attributed, subagent text not published) | Implemented (as Claude) |
| Per-message model switch | Implemented (both paths since 2026-08-16) | Implemented | Implemented (re-pinned every send — sticky overrides) | Not implemented (locked; 409 + composer pin) | Implemented (2026-10-02: the worker sends a `set_model` control request before a message whose model differs from the one it last gave the sandbox; no 409, no composer pin; see [claude-cloud.md](claude-cloud.md)) | Implemented (`setModel` with the `[1m]` id; a switch to a text-only model is refused once the chat holds images) |
| Model discovery / catalog | Implemented | Implemented | Implemented (`Cursor.models.list()`) | Implemented (initialize `_meta.modelState` + CLI fallback) | No discovery of its own: the Claude provider's list under plain ids (`buildClaudeCloudModelList`) | Implemented (`GET /models`; fallback `deepseek-flash`, `deepseek-v4-pro`) |
| Reasoning effort per turn | Implemented | Implemented (plus the derived **Ultracode** tier on xhigh-capable models — a settings flag, not an `EffortLevel`) | Implemented (model params; per-model discovery) | Partial (best-effort `_meta`) | Not applicable (`none` only; `CLAUDE_CLOUD_REASONING_EFFORTS`) | Implemented (low/high/max at spawn, a change respawns the CLI; no thinking-off level, see [deepseek.md](deepseek.md)) |
| Attachments / images | Implemented | Implemented | Implemented (`images` on send; path notes otherwise) | Partial (path notes only) | Partial (inline images only, jpeg/png/gif/webp ≤ 5 MB; any other attachment refuses the turn, there is no path fallback) | Implemented (inline images only for models that take them; paths otherwise) |
| Resume across worker restarts | Implemented | Implemented | Implemented (`cursor_agent_id` + `Agent.resume()` + per-conversation store) | Implemented (`session/load`, capability-checked; visible note on fallback) | Implemented (`claude_cloud_session_id` + `claude_cloud_last_sequence`; a message uuid derived from the queue row keeps a redelivery from sending twice) | Implemented (`claude_native_session_id`, as Claude) |
| Context usage display | Implemented (server-derived from `events.jsonl`) | Implemented | Implemented (window from the model's `context` parameter; shared static fallback) | Implemented (`_meta` tokens; shared static fallback) | Implemented (the session's `context_usage`, read once after each turn; no categories) | Implemented (the CLI's context report, 1M window) |
| Auto-compact window control | Not applicable (no compaction primitive) | Implemented (2026-08-20; applied by a respawn when idle since 2026-10-03, see [claude-sdk.md](claude-sdk.md)) | Not applicable | Not applicable | Not applicable | Implemented (as Claude; 400K unless the chat pins a window) |
| Commit attribution (OAR / vanilla / off, per-folder override) | Not applicable (no CLI setting) | Implemented (2026-10-01, `Settings.attribution`) | Not applicable | Not applicable | Implemented (2026-10-02; the same setting, handed to the sandbox as an `apply_flag_settings` control request) | Implemented (OAR or off from the DeepSeek tab; a folder's vanilla reads as OAR) |
| Auth model | Relay host's CLI login | Relay host's `claude` login, **switchable from the web UI** (`claude auth login/logout`, code pasted back; [claude-sdk.md](claude-sdk.md#account-authentication)) | API key via provider settings (secret-env-file delivery; key rotation respawns workers) | Relay host's `grok` login, **switchable from the web UI** (`grok login --device-auth`, no PTY and nothing pasted back; [grok-sdk.md](grok-sdk.md#account-authentication)) | Relay host's `claude` login (a claude.ai account), read from the CLI's credentials file, never refreshed or stored; the account is changed on the Claude tab ([claude-cloud.md](claude-cloud.md#account-and-authentication)) | API key via provider settings (secret-env-file delivery, DeepSeek workers only; key rotation stops workers) |
| Provider CLI install / update | Detect-only (npm-global under a prefix the relay user cannot write) | Implemented — install / update / **switch to native installer** when the npm global folder is unwritable | n/a (pure npm SDK, no CLI is ever invoked) | Implemented — install / update ([grok-sdk.md](grok-sdk.md#cli-install)) | n/a (no CLI runs a turn; the Claude tab's CLI row covers the login) | n/a (the Claude Code build bundled with the Agent SDK) |

## Relay core (provider-agnostic)

Features the relay implements above the provider layer. These used to live in the Copilot section
but are not Copilot SDK surface.

| Capability | Status | Notes / evidence |
| ---------- | ------ | ---------------- |
| Per-conversation provider binding | Implemented | `runtime_sessions.provider_type` / `provider_model` pin a conversation to `github`, `openai`, or `claude`. A conversation keeps its provider when one is switched off or loses its key: the empty-chat rebind (`reconcileUnstartedConversationProviders`) was removed with the Copilot switch; only `rebindUnstartedOpenAIConversationModel` still changes an empty OpenAI chat's model, stopping and restarting its worker. Worker-kind routing sets `COPILOT_WEB_RELAY_WORKER_KIND` via `applyClaudeProviderEnvironment` (`server/services/session-worker-launch-service.mjs`). |
| Conversation draft persistence + conflict checks | Implemented (version check actually enforced since 2026-09-24) | **Version-checked last-writer-wins.** `PATCH /api/conversation/:id/draft` rejects stale writes with 409 `draft-version-conflict` on a `baseDraftUpdatedAt` mismatch and returns the server draft (text + attachments). An explicit `null` base is conflict-checked only when the request carries `draftSyncVersion: 2` (this client and its pagehide outbox copy); a bare `null` from a pre-versioning tab stays unconditional. Until 2026-09-24 the check never ran: every keystroke nulled the local base, and the 3 s question poll / status paths also scheduled saves, so an idle device overwrote another's draft every few seconds. Client (`server/public/app/conversation-draft-sync.mjs` keeps per conversation the server draft the composer last agreed with; `conversation-view.js` → `persistConversationDraft`): saves happen only on real edits (input, attachments, emoji, explicit flushes on blur / switch / pagehide), poll and status paths call the button-only `syncComposerButtonState`, no-op saves are skipped, an unmodified composer adopts incoming drafts even while focused, and on 409 an unmodified composer adopts silently while a modified one wins and offers the other text back through a **Restore** toast (a swap, with **Undo**). While a send is in flight edit saves are held back and the post-send save carries whatever was typed; a pagehide copy taken mid-send asks for `acceptOwnSend` (passes only if this client's send wrote the newer version) and queued flushes older than five minutes are dropped (page and `sw.js`). Drafts are capped at 20,000 characters (`MAX_CONVERSATION_DRAFT_LENGTH`, mirrored by the client's `MAX_DRAFT_TEXT_LENGTH`), cut at a code-point boundary on both sides; the composer is never truncated. Tests: `conversation-draft-sync.test.mjs`, `sessions-routes-draft-patch.test.mjs`, `conversation-view.switch-guards.test.mjs`, e2e `tests/draft-sync-two-clients.spec.mjs`. |
| Default session workspace root / relaunch | Implemented | Launches and workspace-root updates honor a default CWD setting plus recent-root state (`server/services/workspace-root-defaults-service.mjs` → `resolveDefaultSessionWorkspaceRootState`, `server/services/session-worker-launch-service.mjs`). Since 2026-08-02 extended by `workspace-root-path-policy.mjs` (validation / normalization / allow-list), `workspace-root-relaunch-service.mjs` (`evaluateWorkspaceRootRelaunch`, `evaluateReuseCwdMismatch`, relaunch coalescing), and `session-worker-stop-service.mjs` (`stopSessionWorkerProcesses`). Since 2026-08-05 `POST /api/conversation/bootstrap` accepts a validated `workspaceRootPath` and seeds the configured root before the first worker launch; the New Chat modal offers the known-CWD list (`server/public/app/known-cwd-options.mjs`, shared with the Change CWD picker). |
| Model catalog composition | Implemented | Copilot, OpenAI BYOK, and Claude catalogs are layered into one payload and filtered per conversation provider — `buildModelCatalogWithProviders` wraps `buildModelCatalogWithClaudeProvider` over `buildModelCatalogWithOpenAIProvider` over the base catalog (`server/routes/sessions-routes.mjs`). **Newly discovered models are ingested disabled by design** (`defaultEnabled: false` on every runtime-ingest path in `server/services/model-variant-catalog-service.mjs`; existing rows keep their stored flag): a refresh that "found nothing" usually found the model and parked it — enable via `PATCH /api/model-variants` / the models UI. |
| Queue claim ordering | Implemented | Eligible pending rows are claimed strictly in send order: `ORDER BY timestamp, rowid` across every `findPending*` variant (`server/repositories/message-repository.mjs`) and the owner-transfer scan. Neither `next_attempt_at` nor `retry_count` may rank rows: the old `CASE next_attempt_at` tier permanently ranked once-recovered rows behind every fresh arrival (live 2026-09-20: a steer-recovered row starved 5 minutes while newer messages jumped it), and ranking by `retry_count` ran a recovered older message after newer ones, since dead-worker recovery and `/api/requeue` bump it. Head-of-line protection is the `WHERE` clause's `next_attempt_at` backoff plus `MAX_REQUEUE_RETRIES` (terminal after N); `rowid` makes same-millisecond ties deterministic. |
| Conversation list title filter | Implemented | Sidebar filter input (debounced, case-insensitive title substring, NFC-normalized and folded with `toLocaleLowerCase` so decomposed accents match; multi-character folds like ß/ss are a known limit; × / Escape clears; no persistence). Because the list is paginated, an active filter drains the remaining pages through the infinite loader so it searches every conversation (`server/public/app/conversation-list-filter.mjs` → `drainRemainingPages`; busy loader attempts draw from a separate, larger budget than genuine no-progress retries, and a filter change restarts the drain; wiring in `journal-view.js`). A visually hidden `role="status"` live region announces the match count only when its text changes, saying "N loaded conversations match" when the drain gave up early. The input uses `max(16px, 1rem)` on coarse pointers / the mobile breakpoint so iOS does not zoom on focus. |
| Conversation list 🔥 active filter | Implemented | Toggle left of the title filter (`#conv-active-toggle`, `aria-pressed`, persisted in `localStorage` `copilot_conv_active_filter`). A live-list row passes while it works (`conversationRowState().working`, or `activeTurn` / `running_turn` for a queued turn), its newest activity (`updatedAt`, the relay's `lastActivityAt`, the page's `localActivityAt` stamped by `message_status` / `relay_stream`) is younger than the window, or a card waits in it (the page's pending relay questions, plus the Inbox's own pending items: plan cards and relay asks). ANDs with the title filter; under a group only matching members show (`membersMustMatch`). One timer for the next window edge (`nextActiveWindowEdgeMs`), no poll. Unloaded pages: a targeted drain runs only while the page cursor is inside the window or a known waiting/processing session is not loaded (`activeFilterNeedsMorePages`); the scroll auto-loader is paused under 🔥. The window is the slider under the filter row while 🔥 applies (`#conv-active-window-row`, `#conv-active-window`, stops `ACTIVE_WINDOW_STOPS_MIN` from 1 min to 24 h, default `ACTIVE_WINDOW_MS` = 5 min, persisted in minutes in `localStorage` `copilot_conv_active_window`, an off-stop value snapping to the nearest); moving it re-filters at once. Predicate in `conversation-list-filter.mjs`, the toggle's and slider's DOM in `active-window-slider.mjs`, wiring in `journal-view.js`. |
| Installable PWA shell / scoped manifest / service worker | Implemented | Server renders the shell with a path-relative scoped manifest and versioned service worker (`server/public/index.html`, `server/public/manifest.webmanifest`, `server/public/sw.js`). |
| `/compact` workflow | Implemented | Provider-agnostic: branches to a new conversation seeded with a summary rather than using any SDK compaction primitive. (Claude additionally *observes* host-driven compaction, marks it in the transcript, and configures its window — see [claude-sdk.md](claude-sdk.md).) |
| Conversation archive + row context menu | Implemented (2026-10-02) | `POST /api/conversation/:id/archive` refuses a working chat (409 like delete), stops the idle worker (`stopIdleWorkspaceRootSession` + `markKilled`), sets `archived`, emits `conversation_archived {archived:true}` and archives a Claude Cloud session; `/unarchive` reverses it (cloud `unarchiveSession` — the API has `POST …/unarchive`). `GET /api/conversations?archived=only` is the sidebar's Archived view (`true` = both). `getOrCreateConversation` unarchives on a new message. Browser: `conv-archive` row button, 🗄 toggle + banner, `#chat-menu-archive`, composer disabled for archived chats (`deriveComposerControlState({ archived })`), `context-menu.mjs` (right-click / long press). Tests: route, JSDOM (`journal-view.archive.test.mjs`, `context-menu.test.mjs`), e2e `tests/conversation-archive.spec.mjs`. |
| Agent sessions (`relay_tool` on this relay) | Implemented (2026-10-02), off by default | The relay an agent runs on is a target of `relay_tool` (its name, or `this` = `REMOTE_RELAY_LOCAL_ALIAS`), next to the paired relays: `resolveTarget` / `localTarget` in `server/services/remote-relay-dispatcher.mjs`. Behind `agent_sessions_enabled` (Settings → Relays → Agent sessions; `GET`/`POST /api/settings/agent-sessions`, socket event `agent_sessions_settings_updated`; `getAgentSessionsSettings` / `setAgentSessionsSettings` in `remote-relay-registry-service.mjs`); off answers `REMOTE_RELAY_LOCAL_DISABLED`. Every session carries the tool, whatever is paired or set; with no relay paired and the setting off, `list_relays` says so in a `note`, and the calls that need either refuse (`REMOTE_RELAY_UNKNOWN`, `REMOTE_RELAY_LOCAL_DISABLED`). No pairing, mention, permission or hop: the call runs through `remote-relay-loopback.mjs`, which injects the request into the relay's own Express handler, so bootstrap, message, read, questions, stop and archive are the routes a paired relay reaches; a loopback request (`markRemoteRelayLoopbackRequest`) is an agent's request that the inbound switch does not apply to, and it alone may store an origin with `local: true`. Rules, all in the dispatcher: no `send` / `stop` / `archive` / `wait` / `answer_question` on the caller's own conversation (`REMOTE_RELAY_OWN_SESSION`); `create_session` only from a conversation without an origin (`REMOTE_RELAY_NESTED_SESSION`), with at most `REMOTE_RELAY_LIMITS.localActiveSessions` = 4 created conversations having a pending, processing or parked queue row (`listActiveLocalSessions`, plus creates still in flight; `REMOTE_RELAY_SESSION_LIMIT`), and after the user's Allow on a once-per-conversation card (`ensureLocalSessionApproval`, header "Agent sessions"; stored as an unlock under `REMOTE_RELAY_LOCAL_ID`, so it survives a restart). Any configured provider of `REMOTE_RELAY_PROVIDERS` can be created (no OpenAI Image conversation); `claude-cloud` through `repo` / `branch` (see [claude-cloud.md](claude-cloud.md)). The longest wait of one call is the setting `remote_relay_max_wait_seconds` (default 600, 120–3600 in steps of 60), applied by `validateRemoteRelayToolInput` to every target; a cut wait is reported in the result's `note`. Browser: the section in `agent-sessions-settings.mjs` / `agent-sessions-settings-ui.js`, and the "via agent · “title”" marker on the sidebar row, in the header (`conversation-origin-ui.js`) and on the message badge (`remote-relay-origin-view.mjs` → `localAgentOriginModel`), which opens the creating conversation. Agent rights (`AGENT_RIGHTS` in `shared/remote-relay-contract.mjs`; gate, levels and grants in `server/services/agent-rights-service.mjs`, the group right in `remote-relay-group-gate.mjs`): the payload's `rights` carries `levels` for the rights `AGENT_RIGHTS_IN_SETTINGS` lists (`groups` today) and the live grants ("Allow for this session", newest first); a `POST` takes `rights.levels` and `rights.revoke`. The section draws one block per key of `rights.levels` (label and help line from the mirror `AGENT_RIGHT_LABELS` / `AGENT_RIGHT_HELP` in `agent-sessions-settings.mjs`, kept in step with the contract by its test; a right missing there shows its id), Ask / Always allow as one radio group per right, and the grants with Revoke; no `rights` (an older relay) shows none. Nothing archives a created session automatically. E2E: `tests/agent-sessions.spec.mjs`, `tests/agent-rights-settings.spec.mjs`. |
| Maths rendering (KaTeX) | Implemented | Formulas are Markdown tokens: `server/public/app/markdown-math.mjs` (`useMathMarkdown`, installed in `store.js`) holds the whole grammar for `$…$`, `\(…\)`, `$$…$$`, `\[…\]` and a fenced `math` block, with boundary rules that keep prices, shell variables and Windows paths text; nothing is guessed from bare parentheses. A token renders as a placeholder span (`data-math`, `data-tex`) that passes the sanitiser, and `renderMathInHtml` (`server/public/app/router.js`) fills it with `katex.renderToString` (`throwOnError: true`), cached by mode and TeX; a formula KaTeX refuses keeps its source text (`.math-source`). A message without a delimiter or over 100,000 characters is parsed without the rules. `marked` and `katex` are exact-pinned devDependencies at the versions `index.html` loads, and the three KaTeX tags carry `integrity` hashes of the installed package's files (`router.math.test.mjs` fails when a version or a hash differs). Agents are told the notation through `shared/math-instructions.mjs`. An inline `.katex` box inside a bubble is capped at the bubble's width and scrolls in itself (`server/public/index.html`). A bare `\begin{env}` at the start of a line is a display for the environments KaTeX sets (`MATH_ENVIRONMENTS`); punctuation straight behind an inline formula is kept on its line (`.math-tail`); `\def`, `\gdef` and `\newcommand` hold per message through one KaTeX `macros` object, and such formulas bypass the cache. |
| Native chat fork at message X | Not implemented (SDK gaps) | No public primitive wired in any provider for true server-side branch/fork semantics. |
| Native rewind-to-arbitrary-turn | Not implemented (SDK gaps) | No public API wired for arbitrary rewind; the Copilot CLI exposes last-turn `/rewind` UX only. |

## Changelog

- 2026-11-14: Removed the hand-started standalone relay client (`server/relay.mjs`), the HTTP polling path it and the extension used (`GET /api/pending` now serves only a named session's worker), session sync, the restart orchestrator and the bridge owner. [copilot-sdk.md](copilot-sdk.md) drops the rows only `server/relay.mjs` made true.
- 2026-11-14: Removed the Copilot CLI extension (`.github/extensions/web-relay/`) and with it the Extension engine, the engine choice, the fallback when the SDK is not found, `oar copilot` and the tmux inspector. Copilot, OpenAI (BYOK) and OpenAI Image conversations run on the SDK worker only, which looks the SDK up on every launch; the deprecation gate in [copilot-sdk-worker.md](copilot-sdk-worker.md#burn-in-checklist-deprecation-gate) is closed, and [copilot-sdk.md](copilot-sdk.md) keeps only the rows still true.
- 2026-11-14: Removed the session worker routing, continuation answer routing and generated-image continuity feature flags, and the reserved worker fallback restart flag; all three features are now always-on, and the Settings → Features tab is gone.
- 2026-10-25: **Claude API.** A provider of its own on the Claude worker's runner, with Claude Code on an
  API key from the Claude Console ([claude-api.md](claude-api.md)). It has the Claude column's capabilities and
  models. A Claude chat can switch between the subscription and the key. Spend is estimated on a Check Usage
  card, with an optional monthly cap; there are no Claude plan or usage-limit reports.
- 2026-10-24: **DeepSeek.** A provider of its own on the Claude worker's runner, with Claude Code pointed
  at DeepSeek's Anthropic-compatible API ([deepseek.md](deepseek.md)). It has the Claude column's
  capabilities, except: effort is low/high/max (no thinking-off level), there are no Claude plan or
  usage-limit reports, and auth is an API key.
- 2026-10-20: Corrected stale rows against the code: the SDK engine is the default (since 0.9.2)
  and no longer "experimental, opt in"; Claude Cloud switches models between turns (the matrix
  still said 409 + pin); Claude Cloud's event stream stays open between turns (`idleCloseMs`
  defaults to 0) and `scripts/claude-cloud-live-check.mjs` exists; `COPILOT_PROVIDER_BASE_URL` and
  `COPILOT_PROVIDER_WIRE_API` are set by the relay (the base URL from the OpenAI settings, the wire API
  from the model), not overridable from the environment.
- 2026-10-03: **Compaction in progress, and a compaction window that takes effect.** The Claude
  worker publishes a compaction's start (`metadata: {kind:'compact_boundary', state:'pending'}`)
  and, when it ends without a boundary, `state:'cancelled'`; the page draws one break line per
  message from the LAST compaction entry (`promotedCompactBoundaryEntry(items, {processing})`):
  *Compacting context…* with animated dots while the message is processing, relabelled in place
  to the final line (key `compact:<turn message id>`), nothing for a cancel or a dangling start.
  The live bubble stamps `data-compact-boundary` (`pending` or `<pre>|<post>`) so the line sits
  above it, and shows *Compacting the conversation…*. The window is spawn-only (a live
  `applyFlagSettings({autoCompactWindow})` does nothing), so the worker respawns an idle process
  before a turn-opening delivery instead and notes it on the reply
  (`kind:'compact_window_respawn'`). The 🧠 modal's slider is a draft saved when the modal is
  left (`setSummaryModalLeaveHandler` in `store.js`); the context payload's
  `activeAutoCompactWindow`, `modelContextLimit` and `autoCompactWindowDeferred` drive its notes
  and headline. e2e: `tests/compaction-indicator.spec.mjs`.
- 2026-10-03: **Claude Cloud, finished for now** (rows in [claude-cloud.md](claude-cloud.md)).
  Model switching between turns (`set_model`), turns the session starts by itself as
  continuation replies (event stream kept open), the usage-limit pause, the login nudge through
  the relay for workers, a placeholder for thinking blocks without text, a refresh for the
  repository list, and `scripts/claude-cloud-live-check.mjs`. Both relays (Linux, Windows) pass
  the live check on c478652.
- 2026-10-03: **A worker's reply is never a failure note by its text.** `/api/response` reads a
  failure from the text alone only when the sender names no attempt
  (`resolveTerminalFailurePayload({ inferFromText })`); the page's fix buttons mirror the shape
  rule of `shared/failure-note-text.mjs` (`relay-error-ctas.mjs`, kept in step by a test).
- 2026-10-02: **Conversation archive and a context menu on conversation rows.** See the
  "Conversation archive + row context menu" row under
  [Relay core](#relay-core-provider-agnostic).
- 2026-10-02: **Check Usage reads one provider live.** `GET /api/usage?providers=<ids>` reads the
  named providers live and serves the rest from the last live answer the route keeps per fetcher
  (Copilot quota and billing, Grok, Cursor; the Claude account service's `peekAccountUsage`), all
  reads side by side; the answer carries `live` and `fetchedAt`. The page keeps the last report
  (module state and sessionStorage), renders it at once, refreshes the open tab, and a tab older
  than a minute when it is shown (`refreshUsageProvider`, `mergeUsageReports` in `bootstrap.js`).
- 2026-12-28: **Check Usage opens from the kept cards.** The page keeps the last report per relay
  in localStorage (usage numbers and each card's read time; `plan-usage-cache.mjs`, which replaces
  the sessionStorage copy) and renders it at once. On open, `GET /api/usage?cached=1` asks the
  relay for its kept cards without any provider read (a card it never read says "not read yet");
  per card the newer read time wins. Only the open tab is then read live, and only when its card
  is older than five minutes (`USAGE_STALE_MS`); a tab switch follows the same rule and Refresh
  always reads the open tab. Each card shows a ticking "read 3 min ago", is muted past five
  minutes, says "updating…" while its read runs, and keeps its numbers with a note when the live
  read fails. The answer carries `relayId`.
- 2026-10-02: **Repository picker for Claude Cloud.** New Chat's Repository field suggests the
  repositories the Claude GitHub app can reach (Anthropic's per-organisation list, `GET
  /api/oauth/organizations/{org}/code/repos`, read by the relay and cached a minute) with the
  repositories of earlier cloud chats on this relay first; the Branch field suggests the picked
  repository's branches as the relay host's git reads them (`git ls-remote`, switchable off with
  `OAR_CLAUDE_CLOUD_BRANCH_LOOKUP=off`), default branch preselected. A repository not on the list
  is flagged before the first message. Routes `GET /api/claude-cloud/repos` and
  `/api/claude-cloud/branches` (`server/services/claude-cloud-repo-service.mjs`); see the
  "Repository and branch suggestions" row in [claude-cloud.md](claude-cloud.md).
- 2026-10-02: **Commit attribution in Claude Cloud chats.** The sandbox's Claude Code takes the
  relay's attribution setting as an `apply_flag_settings` control request over the session's event
  API: in the create call in front of the first message, and before a later message when the
  setting changed. `null` takes it out again (vanilla), so nothing has to be restarted. The relay
  delivers `settings.attribution` to `claude-cloud` workers as it does to `claude` ones; a cloud
  chat follows a folder override only when it was started from a folder. See the "Commit
  attribution" row in [claude-cloud.md](claude-cloud.md).
- 2026-10-02: **Agent sessions.** `relay_tool` now also targets the relay the agent runs on
  (its name or `this`), behind the setting "Agents may start and use sessions on this relay"
  (off by default): an in-process loopback client (`server/services/remote-relay-loopback.mjs`)
  runs the dispatcher's requests through the relay's own routes, so a session created here is the
  same as one a paired relay creates, with an origin marked `local: true`. One approval card per
  orchestrating conversation, at most 4 created sessions at work, one level, no acting on the
  caller's own conversation. `create_session` gained `repo` and `branch` for `claude-cloud`, on
  this relay and on paired ones, which lifts the refusal noted in the entry below. The fixed
  600 s ceiling of `wait_seconds` became the setting `remote_relay_max_wait_seconds` (120–3600 s).
  The browser shows "via agent" with the creating conversation's title in the sidebar and the
  header. See the "Agent sessions" row under [Relay core](#relay-core-provider-agnostic).
- 2026-11-10: **Formulas from their delimiters only.** A parenthesis holding an id such as
  `step_2`, or a Windows path with a folder named like a TeX command, was rendered as a formula
  (a guess added for replies that lose the backslash of `\(`). The string pre-pass and KaTeX
  auto-render are replaced by Markdown tokenizers in `server/public/app/markdown-math.mjs`;
  KaTeX moves to 0.19.1 (see the "Maths rendering" row).
- 2026-10-02: **Dollar signs and maths.** Two prices in one paragraph were rendered as one
  formula; a single `$` now opens maths only by the rule in `server/public/app/math-dollars.mjs`,
  and an inline formula wider than the bubble scrolls inside itself (see the "Maths rendering"
  row).
- 2026-10-02: Added the **Claude Cloud** provider (`claude-cloud`, tracked in
  [claude-cloud.md](claude-cloud.md)): Claude Code cloud sessions as OAR conversations. A provider
  of its own, never an alias of `claude` (`session-worker-launch-service.mjs` →
  `NODE_WORKER_DESCRIPTORS`), with a worker that runs no agent: it posts the user's messages
  to the session API the Claude CLI itself uses and follows the session's SSE event stream
  (`server/claude-cloud-worker/`, client and credentials reader in `shared/claude-cloud/`). The API
  is not a documented public one, so every expectation about it lives in
  `shared/claude-cloud/api-client.mjs`, the provider is off by default, and nothing is asked of
  Anthropic by the settings tab or the usage modal while it is off. New Chat takes a GitHub
  repository and branch, filled from the folder (`GET /api/git/remote`); the session is created by
  the first message; the binding (`claude_cloud_session_id`, the sequence number of the last
  finished turn, the cost) is reported through `POST /api/claude-cloud-session` and stored by
  migration 0007's columns. Redelivery is safe because the message uuid is derived from the queue
  row (`claudeCloudMessageUuid`). No steering, no relay modes, no effort, images as the only
  attachments, and `relay_tool create_session` refused the provider at first (lifted the same
  day, see the entry above). Check Usage gained a
  Claude Cloud card and, while the provider is on, live account windows on the Claude card
  (`claude-account-usage-service.mjs`, `plan-usage-claude-cloud.mjs`, `normalizeClaudeAccountUsage`);
  the Claude card's extra-usage amounts are now read as minor units (they showed 100 times too
  high).
- 2026-09-25: **Post-audit follow-ups.** Background-task panel: subagent rows show the API model the agent
  really runs on (from its `parent_tool_use_id` frames, not the spawn alias) beside the kind pill and the
  live tool call with the transcript's emoji (`recordSubagentActivity` → `model` + `lastToolCall`, published
  only on a change to a live task); the panel body (previews + tasks) scrolls under a landscape-safe cap
  (`clamp(64px, 100dvh - 296px, min(45vh, 420px))`). Phone landscape keeps the portrait text size
  (`text-size-adjust: 100%`, height-based root clamp). The transcript keeps its reading position through
  rotations / resizes / the keyboard (`server/public/app/transcript-viewport-anchor.mjs`: at-bottom or
  top-row + hidden share, re-applied on every resize step; the font-scale change reuses it). A reader
  following the end stays there when the composer or the background-task panel grows under the transcript
  (`server/public/app/transcript-jump-bottom-view.mjs`, ResizeObserver re-pin), and a ⌄ button with a
  new-row badge jumps back to the end (`server/public/app/transcript-jump-bottom.mjs`). Claude worker:
  a settings change between turns (`setModel` / `setPermissionMode` / `applyFlagSettings`) makes the CLI
  re-init before the push, which used to route the answer to a continuation row and strand the delivered
  message — now expected (`settingsReinitExpected`, see [claude-sdk.md](claude-sdk.md)). A test fixture
  carrying a personal domain was replaced (the hygiene guard does not cover domains). Copilot SDK worker
  rows corrected (steering is continuation-only today) and a Claude-parity handover for steering +
  background handling was drafted (local plan `copilot-sdk-steering-background-parity.md`).
- 2026-09-24: **Steering audit fix wave** (pre-0.9.3). Claude steering: messages sent during a hold
  (question card / plan approval, compaction) are handed back to the queue (`steering-held` requeue
  class, `worker.unready`) and steer in when the hold ends — the composer reads **Queue** instead of
  disabling, and cards are never bypassed; consumed steers settle at most once (worker settling set,
  `queue.consumed_at`, terminal `relay.steer-settle-failed` instead of a requeue); Stop suppresses the
  CLI's follow-up turn for already-pushed steers, which settle `stopped` with a one-tap **Resend**;
  folds get their own `folded` kind and replies anchor by `messages.source_message_id` (migration
  0004); the live-turn picker ranks by last output time. Draft sync: the version check now actually
  runs (see the draft row) — idle devices no longer overwrite other devices' drafts. Also: claim
  order strictly by send order including retried rows, sidebar filter polish, sticky live-bubble
  Stop, screenshot-only pending sends. Details: [claude-sdk.md](claude-sdk.md) steering row.
- 2026-09-24: `@anthropic-ai/claude-agent-sdk` → 0.3.281 (bundled Claude Code 2.1.281) for
  **Claude Opus 5.5** (`claude-opus-5-5`, now the SDK's `default`/`opus[1m]` alias). Discovery
  (`refreshClaudeProviderModels` → `supportedModels()`) always runs the SDK-bundled CLI, so a
  standalone `claude update` never surfaces a new model on its own; an npm bump plus relay restart
  does.
- 2026-09-20: **Multi-steering** — the per-turn steer cap on Claude conversations is gone
  (unbounded, Claude Code parity), and the composer never doubles as Stop anymore: "Steer" only with
  a live turn plus draft, disabled while steering is held (superseded 2026-09-24: now "Queue";
  question card / plan approval, compaction,
  post-compaction adoption — the hold rides the worker heartbeat as `steeringState()` into the worker
  registry and down to `deriveComposerControlState`), stopping lives solely on the bubbles. Shipped on
  top of a fix wave the first live days surfaced: the fold reaper no longer counts live background
  tasks as "not idle" (a hung 35-minute Bash task had wedged a steered row — steer slot occupied,
  `worker.ready` suppressed — until the task exited; just-settled tasks and API-retry storms still
  hold the clock), folded steers settle sequentially in push order, subagent chatter
  (`parent_tool_use_id` frames) can no longer attach a pending entry, and queue claim ordering became
  strict FIFO after the old `next_attempt_at` ORDER BY tier starved steer-recovered rows behind every
  fresh arrival. Also: `session-repository.mjs` lost its 25 dead queue/message statement copies
  (shadowed by `message-repository.mjs` in the runtime spread since the split — 8 had silently
  fossilized), and `@anthropic-ai/claude-agent-sdk` moved to 0.3.278 (bundled Claude Code 2.1.278;
  the bundle is now a manifest + extract-at-runtime layout instead of a `vendor/` directory).
- 2026-09-19: Mid-turn steering shipped for Claude conversations (single-steer at first; see the
  [claude-sdk.md](claude-sdk.md) row for the fold model and the same-day corrections), and the
  conversation sidebar gained a **title filter** that auto-drains the paginated list so it searches
  every conversation.
- 2026-08-31: Provider CLIs can be **installed and updated from the web UI**, and the **Grok account
  can be signed in and out** there. The trigger was a dead end: a Grok turn failed with
  `relay.grok-cli-missing` and the only fix was a shell on the relay host — the exact thing the relay
  exists to avoid. A frozen server-side descriptor table (`server/services/cli-install-service.mjs`)
  holds the vendors' own one-liners; nothing a caller sends ever reaches a command, an unknown id is a
  400, and the streamed log is escape-stripped before it is broadcast. Success is decided by exit code
  **plus a post-install resolve**, never by parsing installer output, and the resolved absolute path is
  bound in-process (`GROK_CLI_COMMAND` / `CLAUDE_CODE_EXECUTABLE` + a PATH hoist) and persisted to
  `config.json`, so a fresh install works without a relay restart. Grok's login turned out to be
  *simpler* than Claude's — probed live on Build 1.0.13: `grok login --device-auth` needs no PTY and
  nothing is pasted back, so `grok-auth-service.mjs` drops a whole state and there is no `/login/code`
  route. Two side findings landed with it: an npm-global Claude that can no longer auto-update now gets
  Anthropic's own prescribed fix as a button (`claude install`, labelled with the shadowing
  consequence), and `CLAUDE_CODE_EXECUTABLE` was missing from the tmux worker env allowlist, so a bound
  Claude binary was silently dropped on that path while the detached path honoured it. Terminal turn
  failures with a known stable code now render fix-it buttons on the bubble
  (`relay-error-ctas.mjs`: **Install Grok CLI**, **Sign in to Grok**, **Claude settings**) — the
  mechanism the Claude relogin plan had described but never built. Cursor is deliberately out of
  scope: `@cursor/sdk` is a pure npm package and the relay invokes no `cursor-agent` binary.
- 2026-08-31: Added a second **engine** for Copilot conversations — a headless SDK worker
  (`server/copilot-worker/`, tracked in [copilot-sdk-worker.md](copilot-sdk-worker.md)) that drives
  the CLI's bundled SDK over JSON-RPC instead of the `copilot` TUI plus the web-relay extension. One
  plain Node process per conversation, like Claude/Cursor/Grok: no PTY, no extension bootstrap, and a
  first run that needs only a logged-in Copilot CLI. Chosen per relay in Settings → Providers →
  Copilot; **Extension stays the default** until burn-in passes, and the toggle refuses (409, with
  the reason rendered in the panel) when `COPILOT_SDK_PATH` did not resolve at boot or session-worker
  routing is off. The engine picks a worker *kind*, not a provider type, so the provider types,
  model catalogs and usage cards are untouched. New per-turn billing ingest
  (`POST /api/copilot-plan-usage` → snapshot key `copilot-sdk`) surfaces real spend (`totalNanoAiu`)
  and overage (`quotaSnapshots.cfi_overage`) — neither is visible relay-side — as an additive
  **Last SDK worker turn** section on the Copilot card, withheld after 7 days. Accepted losses for
  the SDK engine: no tmux inspector, no thinking stream on hosted models (reasoning is encrypted),
  structured elicitation declined. Live probes settled three things worth remembering: subagent
  `agentId` lives on the event *envelope* and is not `toolCallId`; `includeSubAgentStreamingEvents:
  false` also guts the parent's tool-call streaming; and `mode: 'immediate'` does not preempt an
  in-flight model call, with the whole steered interaction closing on a single `session.idle`.
- 2026-08-17: Claude background tasks stopped being opaque rows. `local_workflow` tasks now carry a
  live progress digest the worker reads off the CLI's on-disk workflow state (journal while running,
  run record once it lands — the record is written only at completion), clamped in the worker and
  re-clamped independently by the relay (`sanitizeWorkflowProgress`); the background-task panel folds
  it out as a phase/agent tree with per-agent state, model, and tokens. Completed workflows persist
  their final digest per response message (new `workflow_runs` table, written inside the finalize
  transaction) and render as a collapsed **Finished background task** card in the transcript from the
  same renderer, so it survives reloads. Panel rows were reworked for phones: kind badge stacked over
  Stop, an always-visible token count, and 2-line wrapped text instead of single-line ellipsis. Also
  the client's conversation-switch staleness class: seven guards in `conversation-view.js` (send
  target + composer settings captured before any await, share-toggle reload, both paginators, session
  pill, and a `0%` quota badge that was hidden by `Number(null) === 0`), connect-resync now retries
  with backoff instead of dying on one failed fetch, and foreground recovery isolates its five steps.
- 2026-08-17: Added the **Ultracode** effort tier for Claude sessions. The Agent SDK exposes
  `ultracode` as a session-scoped settings flag (xhigh effort plus standing workflow orchestration),
  not an `EffortLevel`, so the relay carries it as a sentinel on the normal effort ladder — derived
  for xhigh-capable models, clamped like any tier on the send path, and translated only in the worker
  (spawn `settings`, mid-session `applyFlagSettings`). Both selectors label the rung "Ultracode" with
  a cost tooltip; it is never a silent default. The four duplicated Claude effort ladders are now one
  (`server/services/provider-reasoning-effort.mjs`). Live-verified both toggle paths on
  `claude-opus-5`.
- 2026-08-16: Merge-readiness review wave (all providers). Queue/provenance: terminal failures
  now record `executed_provider` + run the mismatch check (the original hijack signature exited
  uninstrumented), keep their thoughts, and reconcile still-running `subagent_runs`; the
  relay-eligible provider set lived in `shared/provider-routing.mjs` (removed in 0.9.49);
  the relay's provider-mismatch refusal no longer burns a retry; recovery counts against
  `MAX_REQUEUE_RETRIES`; dead workers are detected in ~30s (socket-close probe + sweep) instead
  of the 600s stale window; all three node workers install crash guards and tee output to
  `server/logs/worker-<sid>.log`. Claude: persistent-process wedges fixed (discarded
  continuations, between-turn chatter, respawn races, control-poller handle scoping), init model
  backs `auto` responses, narration demotion works under per-block delivery, attachment guards
  enforced, background-agent questions ride continuation turns, targeted stop for backgrounded
  subagents via `stopTask`. Cursor: auth retry budget 2 covering thrown errors with ask_user
  unblocking, busy retry uses `LocalSendOptions.force`, merged-stream drain-before-throw + stall
  watchdog, context-window lookups timed and negative-cached, store handles closed, **subagent
  text/thinking attribution via `tool-call-delta`** (live-probed; the documented "no
  parent-attribution field" was wrong for 1.0.27), plan-usage first-report seeding, key rotation
  respawns workers. Grok: out-of-turn permission requests answered (deadlock class closed), tool
  names from title/name instead of the ACP category (subagent detection can fire now), user turn
  ceiling honored (0 = unlimited), long-quiet terminals stop deferring the stall watchdog,
  resume failures surface a note, empty turns publish the shared note. Copilot: standalone
  relay's per-message model switch wired (was dead code), extension publishes the shared
  empty-turn note. E2E isolation: `features.mjs` honors `COPILOT_WEB_RELAY_CONFIG`, and the
  test server's HOME points at the temp state root (the import sweep was pulling the host's
  real sessions into "isolated" runs).
- 2026-08-20: Claude auto-compaction became visible and adjustable. The context modal gained a per-conversation auto-compact window slider (`shared/auto-compact-window.mjs`, `conversations.auto_compact_window`; NULL = Auto) applied via `applyFlagSettings` on the next delivery, plus a read-only line naming the window in force and its `autocompactSource`. Fixed the payload beneath it: `autoCompactThreshold` is tokens, not a percent, which had made `buffer_tokens` clamp to 0 for every Claude session; free space and buffer are now disjoint slices (they described the same unused tokens, so the usage grid summed past 100% and scaled itself down). Compactions render as a transcript break row carrying pre/post tokens through new `relay_activity.metadata_json`, alongside day separators and a scrollbar rail of boundary dots. Composer context-window options are scoped per model+provider — `claude-opus-5` had been offering Copilot's 264k/1000k choice on Claude conversations, where the SDK reports a flat 1M window.
- 2026-08-12: Rebuilt the Claude worker around one persistent CLI process per conversation (`claude-session-process.mjs`, pushable streaming input) — fixes background tasks being killed seconds after each reply (incident conv `2353a9eb`: the per-turn process + `local_bash` gate exclusion orphaned E2E runs and their "you will be notified" continuations). Background tasks of every type now keep the process alive between turns; task-notification continuations publish as their own relay turns (`POST /api/continuation-turn`, `kind='continuation'` queue rows — never deliverable, torn down instead of requeued; heartbeats now refresh every owned row via `activeQueueMessageIds`). New composer fold shows the live task set (from `POST /api/background-tasks` + `background_tasks` socket event) with per-task Stop (`worker.control` push → `query.stopTask()`); Stop-turn maps to `query.interrupt()` so tasks survive; per-turn model/mode/effort switch live via `setModel`/`setPermissionMode`/`applyFlagSettings`. New "Background task timeout" settings slider (`shared/background-task-timeout.mjs`, default No limit) caps task-only process holds; idle processes exit after 10 min (`CLAUDE_RELAY_IDLE_SHUTDOWN_MS`) and resume on demand.
- 2026-08-09: Fixed the Cursor context gauge (SDK `models.list()` dropped the window field; it now lives in the `context` parameter values, which `readModelContextWindow` parses from the default variant) and added live Cursor plan-quota bars (Total/Auto/API % + reset date) to Check Usage via the dashboard API. The session cookie resolves automatically from the relay host's Cursor IDE login (`state.vscdb` access token, read in place — never copied; the db can be multi-GB), with a user-pasted `WorkosCursorSessionToken` or `CURSOR_SESSION_TOKEN` env var as the headless-host override (new `cursor-dashboard-usage.mjs` + settings field). Hosts with neither (the Linux relay) now get an explicit card message naming the missing token instead of an empty panel. `agent.getUsage()` is 403 feature-gated for individual accounts, which is why the local spend ledger stayed empty.
- 2026-08-08: Grok Check Usage now shows the live weekly SuperGrok quota bar with its reset date — fetched from the CLI chat proxy's `/v1/billing?format=credits` using the relay host's own `~/.grok/auth.json` login (`server/services/grok-billing-usage.mjs`), best-effort per request, estimated meters demoted to secondary when live data is present.
- 2026-08-08: Grok audit fixes before first deploy: guarded the ACP client's `'error'` emit (a missing `grok` CLI could crash the relay server via `ERR_UNHANDLED_ERROR`), spawn cwd now honors the conversation workspace, model locked per conversation (409 `GROK_MODEL_REQUIRES_NEW_CONVERSATION` + composer pin), reasoning effort forwarded on prompt `_meta`, context usage gauge implemented (`/api/grok-context-usage`), plan boards + busy retry + requeue-on-empty + terminal-error field parity in the worker, discovery timeout no longer leaks agents and the CLI fallback is async, plan-usage hardening (negative-value rejection, full-precision accumulation, binding-validated route, worker source badge).
- 2026-08-08: Grok plan usage on Check Usage — per-turn tokens/cost from ACP prompt `_meta`, optional monthly allowance meter, card hidden when Grok disabled, billing link `console.x.ai`.
- 2026-08-08: Added the Grok CLI ACP provider (`server/grok-worker/`) with host-login settings, worker routing, model catalog layer, and frontend picker/badge. Control surface is `grok agent stdio` (no npm agent SDK).
- 2026-06-20: Wired SDK `hooks.onPostToolUse` in extension mode for subagent lifecycle publishing.
- 2026-06-20: Wired SDK history-fetch polling to `session.getEvents()`; behavior is guarded when runtime lacks the method.
- 2026-06-20: Added installable PWA shell support with a scoped manifest and versioned service worker.
- 2026-06-20: Added session history refresh, default session workspace root settings, draft version conflict handling, and subagent lifecycle tracking.
- 2026-07-13: Removed conversation draft persistence feature flag; draft persistence is now always-on.
- 2026-07-23: OpenAI BYOK image conversations call the Images API directly from the relay, outside the SDK turn path.
- 2026-07-25: Added image operation continuity so a generated image can be used as the source for the next turn.
- 2026-07-30: Added per-message share visibility (`hidden_from_shares`), filtered out of shared views.
- 2026-08-01: Added the Claude Agent SDK provider (`server/claude-worker/`) with its own coverage table.
- 2026-08-01: Corrected `resumeSession()` / `listSessions()` from "Not implemented" — both are used by the SDK session import service.
- 2026-08-01: Corrected the documented "plain-text question auto-conversion" fallback — no such code exists; `ask_user` is still the only path to a question card.
- 2026-08-01: Re-anchored all evidence from line ranges to file + symbol references after finding the ranges stale.
- 2026-08-02: Split the tracker into `docs/feature-tracker/` — this README (capability matrix, relay-core rows, changelog) plus one file per provider SDK.
- 2026-08-02: Corrections from a full re-audit: `availableTools` is now Partial (empty list passed on history-import resume); elicitation validation actually lives in `shared/question-schema.mjs`, not the schema view; `session.getEvents()` is called only by the import service; the Claude SDK has a second (dynamic) import site in `server-runtime.mjs` for model discovery; the extension path is allow-all via `onPreToolUse` `permissionDecision`, not via CLI posture alone.
- 2026-08-02: Added newly landed Claude surface: `task_notification` system messages, the phantom zero-work result skip, `compact_boundary` activity, `modelUsage`/cost fields on results, and transcript-anchored Session roots.
- 2026-08-02: Added [cursor-sdk.md](cursor-sdk.md) as the implementation reference for the planned Cursor provider.
- 2026-08-02: Implemented the Cursor provider end-to-end: `server/cursor-worker/` (adapter, merged-stream normalizer, `ask_user` custom tool, turn runner, entry), relay integration (`provider_type 'cursor'`, settings routes + catalog layer, worker-kind launch routing with a generalized secret-env-file, `cursor_agent_id` column, `/api/cursor-agent-id` + `/api/cursor-context-usage`), and the full frontend. Live validation (spike checklist in cursor-sdk.md) pending.
- 2026-08-02: Promoted `ask-user-bridge`, `control-poller`, and `countPlanLikeLines` from `server/claude-worker/` to `shared/` (parameterized for multi-provider use; Claude behavior unchanged).
- 2026-08-02: New Chat now opens the provider picker when any managed provider is enabled — previously only an enabled OpenAI provider unlocked it, leaving Claude-only/Cursor-only setups without a path to the picker.
- 2026-08-02: Live-validated the Cursor provider with a real key: model discovery (35 models), a streamed relay turn with thoughts, a full ask_user question-card round trip (10/10 tool compliance in the spike), context usage capture, and worker-kill resume via `cursor_agent_id`. Fixed `classifyCursorError` to match the live busy signal (`UnknownAgentError("… already has active run")`). Full results in [cursor-sdk.md](cursor-sdk.md).
