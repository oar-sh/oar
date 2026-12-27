# Copilot Relay Operating Instructions

When changing anything related to the web relay (`server/`, `shared/`, `bin/`):

1. Use a **single runtime owner**: one relay per checkout or install.
   - The relay is started with `oar start`, the service (`oar service install`), or `pnpm start` (`node server/server.js`) in a checkout. Every provider, Copilot included, runs in a session worker the relay starts for each conversation (Copilot, OpenAI BYOK and OpenAI image sessions on the Copilot SDK worker in `server/copilot-worker/`).
   - Never run a second server beside the one that owns the port.
   - `node server/server.js` is the only server entry point (`pnpm start` is an alias for it). Its role is argv-driven — `--relay-runtime` marks the supervisor's worker child, `--supervised` hands restart ownership to the spawner. Never signal the role through the environment; it is inherited by tmux workers and the agent CLIs.
   - Never kill or restart the node process bound to port `3333` unless the user explicitly gives permission to restart the web relay.
2. Before any restart, stop stale relay/watchdog processes from earlier runs (especially detached shells) so only one web relay remains bound to `:3333`.
3. Only restart the web relay after explicit user permission. Manual restarts must use the authenticated localhost API (`POST /api/relay/shutdown`); do not use direct process kills or respawn scripts.
   - Include `restart: true` in the request body for an intentional self-restart; omit it for a plain shutdown.
   - Preferred restart request body: `{ "reason": "manual-restart", "requestedBy": "localhost-api", "restart": true }`.
   - `POST /api/relay/shutdown` is queued and only actually exits once the current turn is idle, so do not wait for it to "interrupt" an in-flight turn.
   - Never pass `immediate` in that request body: it restarts without waiting for the running turns, which only the user may decide (**Restart now** in the web UI).
4. Verify relay health after changes:
   - `GET /api/status` answers, and `sessionWorker.workers[]` lists the workers of the running conversations
   - Queue is draining (`pendingCount`/`processingCount` moving or zero)
   - Exactly one listener owns port `3333`
5. Check logs for startup and processing errors:
   - Relay/server logs from `server.js` (`server/logs/server.log` in a checkout; `oar doctor` names the folder of an install)
   - Session worker logs in the same folder: `worker-<conversation id>.log`
6. If the agent asks a clarification question, answer it in the web relay question card UI element (displayed in the relay dashboard) instead of auto-answering in code. If no clarification question appears, proceed with the next step.
7. Per-message execution mode lives in the browser composer (`plan` / `ask` / `agent` / `autopilot`) and is stored with each queued turn.
8. When a turn needs user input, always use `ask_user` rather than asking inline text.
9. In `autopilot`, still use `ask_user` for clarification; the worker passes it to the relay, which shows a web question card.
10. Do not spawn Copilot CLI client instances for tests or debugging without explicit user permission; ask first if a test would launch one.
11. When tracing a stuck or missing message, follow this exact sequence to locate where it stopped:
   - Collect identifiers first: `conversation_id`, approximate timestamp, and message text (or `message_id` if available).
   - Trace server flow in `server/logs/server.log` for that conversation:
     - `QUEUED` (accepted by relay)
     - `DEQUEUED` (picked for execution)
     - `RESPONSE` (completed)
   - Trace the worker in `server/logs/worker-<conversation id>.log` for the same window: the turn it received, and its completion or failure.
   - Check DB queue truth in the relay's database, `server/data/oar.db` (`server/data/copilot.db` on installs from before 0.9.20; `oar doctor` names it), `queue` table, for the specific row status (`pending`/`processing`/`done`) and ownership (`owner_sdk_session_id`, `runtime_session_id`).
   - Check live runtime snapshot via authenticated `GET /api/status`:
     - `sessionWorker.workers[]` entry for the target `sdkSessionId`
     - queue counters (`pendingCount`, `processingCount`)
   - Validate worker PID reality: if status says `ready/processing` but the worker PID is not running, treat as stale worker registration.
   - Conclude with a one-line stop point: **accepted but not dequeued**, **dequeued but no response**, or **response emitted but UI missed update**.

Do not consider relay-related work complete until restart + status + log checks pass.

## Running Tests

- **Install:** `pnpm install --frozen-lockfile` (pnpm 11.29.1; see `DEVELOPING.md`, "Getting
  pnpm"). Never run `npm install` or `npm ci` at the root: it writes a `package-lock.json`,
  which the tests and the pre-push hook refuse.
- **Unit tests:** run `pnpm test`. This is always safe while the live relay is running — unit
  tests use in-memory SQLite, temp dirs, and injected process fakes; they never touch
  `server/data`, port `3333`, or real processes. Never stop or restart the relay to run them.
- The unit suite is green as of 2026-08-02; treat any failure after your change as a
  regression to fix, not pre-existing noise. If you find already-failing tests, establish
  the baseline (`pnpm test` on a clean tree) before concluding anything.
- **E2E tests:** `pnpm run test:e2e` spawns its own isolated server (free port, temp
  `COPILOT_WEB_RELAY_DATA_DIR`/`COPILOT_WEB_RELAY_CONFIG`, and
  `COPILOT_WEB_RELAY_DISABLE_CLI_SPAWN=1` so no real CLI clients or workers are launched)
  and may run beside a live relay. Playwright specs must get the relay URL, token, and DB
  path from `tests/e2e-env.mjs` only — never read `server/config.json`, never open
  `server/data/oar.db` (or `copilot.db`), and never target `http://127.0.0.1:3333` from a test.
- **Never run `tests/agents/` smoke tests or anything that sends prompts through the live
  relay or spawns Copilot CLI clients without explicit user permission** (see rule 10 above).
  They are excluded from `pnpm test` on purpose.

## Writing Tests

- **Never put personal data, machine fingerprints, or secrets in test files:** no real
  usernames, home directory paths, hostnames, e-mail addresses, IP addresses, auth tokens, or
  API keys — including values read from the local machine or config files. Use fictional
  fixtures instead: `C:\Users\dev`, `/home/dev`, `user@example.com`, clearly fake tokens.
  `server/test-hygiene.test.mjs` enforces this and will fail the suite.
- Do not branch on `process.platform` in tests. Inject platform/homedir/env/spawn dependencies
  into the code under test and pass explicit values (`'win32'`, `'linux'`), so the suite runs
  identically on every OS. If a test truly requires host OS behavior, either gate it with an
  explicit `{ skip: process.platform !== '<os>' }` option (it then reports as *skipped* on the
  other OS, never as failed), or — when the point of the test is real host behavior such as fs
  semantics or path helpers — annotate the line with a `host-platform: <reason>` comment.
  `server/test-hygiene.test.mjs` enforces this: any other `process.platform` reference in a
  test file fails the suite.
- The `tests/` directory is gitignored: files there never appear in `git status` and content
  searches skip it by default — search it explicitly when tracing test behavior.

## Git Commit Policy

- **Never commit on `main` without explicit user instruction.** The user decides when changes are committed to main.
- On feature branches, only commit autonomously during a large, multi-step implementation where it is clearly expected as part of the work.
- When in doubt, always ask before committing.
- Never push without explicit user instruction.
- Work happens on a topic branch (`dev/<topic>`) that is pushed to the private remote `work`, never to `origin`. `main` is the only branch the public repository receives, and it only moves through `pnpm run land`, which squashes the branch into one commit after the hygiene guard, the unit suite and the end-to-end suite passed. Never use `git push --no-verify`. See `DEVELOPING.md`, "Branches and landing".
- Never run `git reflog expire --all` or `git gc --prune` by hand: they can delete stashes. `node scripts/prune-local.mjs` lists what a prune would remove, and only deletes with `--apply` after the user agreed.
- Invent every name that goes into a fixture, comment, doc or commit message; never copy session titles, repository slugs, branch names, ticket ids, accounts or hosts from a live relay, a log or the machine.
