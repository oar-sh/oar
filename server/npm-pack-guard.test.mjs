/**
 * Publish-time guard for the npm tarball (there is deliberately no CI — this
 * runs inside `npm test`, which the release script requires to pass before
 * `npm publish`). Fails closed: anything secret-shaped or test-shaped in the
 * pack list is a failure, as is silent bloat past the recorded ceilings.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CHANGELOG, trimChangelog } from '../scripts/changelog-trim.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Raise deliberately (with a changelog entry) — never because a run went red.
// 450 until 2026-10-13; four changes of that day added small modules:
// keeping background tasks across a relay restart (the task store, the view
// of unreported background work, the task digest, the kept posts), previews
// that survive a restart (the preview store and its migration), session
// groups (migration 0014, the group repository, the group routes, the
// list-order, group-state and turn-state modules) and the transcript that
// stays where the reader is (the viewport anchor): 462 entries. 470 until
// 2026-10-16; share management (migration 0016, the share repository, the
// access log, the share list and the Sharing tab) took it to 473. 480 until
// 2026-10-16; path privacy in shared views and About OAR (its service, route,
// view and modal) took it to 482. 490 until 2026-10-17; the task console (the
// text pipeline, the output service and rooms, the spool, the console modules,
// the Claude, Copilot and Grok task-output pieces) took it to 501, and the
// transcript island module to 502. 510 until 2026-10-19; the task rows kept
// over a restart and the note to interrupted sessions (migration 0018, the
// row store, the resume service and its note view) and the queued restart's
// banner (the restart queue, its picture of what runs, its routes and its
// banner module) took it to 513. 520 until 2026-10-20; the take-over of the
// database earlier autostart launchers used and the install-time copy of the
// one inside the package (three modules) took it to 522. The two developer
// READMEs left the package for GitHub on 2026-10-21: 519. 530 until
// 2026-10-23; questions that don't block and the Inbox (migration 0023, the
// ask service, its link and routes, the shared module, the Inbox view and
// its page module) took it to 535. 540 until 2026-10-24; the DeepSeek
// provider (settings service, API client, model table, its worker entry and
// Claude-runner backend, and the Claude worker's shared main) took it to 541.
// 560 until 2026-10-25; the Claude API provider (its settings service, the
// Anthropic API client, its worker entry and Claude-runner backend, and the
// CLI pins it shares with DeepSeek) took it to 564, and the rest of the
// Claude API work (the billing switch and its swap, the subscription key
// check, the usage service and spend card, four migrations) to 573. 590
// until 2026-10-30; the worker recycle (the shared build id, the simple
// steering state, the worker replacement and the recycle service) took it
// to 597. 610 until 2026-11-04; the 0.9.21 round took it to 607, and an
// idle relay that wakes less (its idle timers, the worker keepalive, the
// queue wake hook) to 610. 640 leaves room for the 0.9.22 work. 660 until
// 2026-11-07; the agent SDKs installed on demand (their pins folders, the
// store, the loader and the Settings rows) took it to 630 and beyond.
// 680 since 2026-11-08: image previews took it to 663 (the image stream
// reader and the preview turns on the server, shared/openai-image-previews,
// the composer's image module and controls and the placeholder in the
// client); the image cost and presets work that follows adds about eight
// (the price table, the spend contract, the presets, their services and
// client parts). 720 since 2026-11-11: agent auth (the route policy, the
// principals, the owner secret store, browser sessions and their
// migration, the auth routes, Settings → Security) took it to 678; the
// peer keys that follow it add their own. 760 since 2026-11-12: 0.9.27
// features (auth, peer keys, security UI) took it to 694 entries. 690
// since 2026-11-14: the Copilot CLI extension left the package (695 entries
// before, 664 after). 691 since 2026-11-16: the queue insert that unarchives
// (server/repositories/queue-insert.mjs) took it to 691. 692 since
// 2026-11-16: the Windows stop of the relay's whole process tree
// (server/services/windows-relay-process-tree.mjs). 693 since 2026-11-16:
// the worker liveness probe the dead-worker detection and the archive share
// (server/services/worker-session-liveness.mjs). 695 since 2026-11-16: the
// Copilot switch (server/services/copilot-settings-service.mjs and migration
// 0043). 696: its Settings switch (server/public/app/copilot-settings-ui.js).
// 697: New Chat's provider list (server/public/app/new-chat-providers.mjs).
// 698 since 2026-11-17: the word-by-word prefix matcher both prompt
// sanitizers share (server/public/app/whitespace-flexible-match.mjs).
// 699: compacting a conversation, now a module of its own
// (server/services/conversation-compaction-service.mjs). 700: the PWA
// shell version, moved out of the runtime (server/services/pwa-shell-version.mjs).
// 701 since 2026-11-18: the Claude worker's quiet-turn watchdog, a module of
// its own (server/claude-worker/claude-quiet-turn.mjs). 702: the Claude CLI's
// process tree on Windows (server/claude-worker/claude-cli-process.mjs).
// 706: the Inbox's filters, groups, folds and steady scrolling, and the 🔥
// window slider (server/public/app/inbox-sections.mjs, inbox-view-state.mjs,
// inbox-scroll-anchor.mjs, active-window-slider.mjs).
// 707 since 2026-11-20: relay_info and the catalogue reading it shares,
// moved out of the dispatcher (server/services/remote-relay-info.mjs).
// 781 since 2026-11-23: the app shell page policy module
// (server/services/app-shell-csp.mjs), and the browser libraries the page
// used to load from CDNs, which now ship in server/public/vendor (73 files:
// marked, KaTeX with its 60 font files, highlight.js, their licences and the
// manifest).
// 782: server/public/app/app-base.mjs, the base path the app takes from the address.
// 783: the agent rights' gate (server/services/agent-rights-service.mjs).
// 784: the relay_tool's session groups and the groups right, moved out of the
// dispatcher (server/services/remote-relay-group-gate.mjs).
// 787: projects on their home relay: the migration, the repository and the
// service (server/migrations/0044-projects.mjs,
// server/repositories/project-repository.mjs, server/services/project-service.mjs).
// 788: the projects' commit check (server/services/project-commit-check.mjs).
// 789: the projects' verifier (server/services/project-verifier.mjs).
// 790: the relay_tool's reply and progress helpers, moved out of the
// dispatcher (server/services/remote-relay-replies.mjs).
// 791: the project slice a session works on (server/migrations/0045-session-project-ref.mjs).
// 792: its reading, writing and checks (server/services/session-project-ref.mjs).
// 793: relay_tool's project actions (server/services/project-tool.mjs).
// 794: a paired relay's agent on this relay's projects (server/services/project-peer.mjs).
// 795: the project actions on a paired relay (server/services/project-remote.mjs).
// 796: the tracker outbox's table (server/migrations/0046-project-outbox.mjs).
// 797: updates for a paired relay that did not answer, delivered in order (server/services/project-outbox.mjs).
// 798: the owner's Verify / Reject card in the Inbox (server/services/project-owner-card.mjs).
// 799: a pending commit check run again from the verifying relay (server/services/project-recheck.mjs).
// 800: the views that take the transcript's place leaving each other (server/public/app/main-views.js).
// 801: the Projects list and the group routes (server/routes/project-routes.mjs).
// 802: the Projects view and the sidebar's project line, without the page (server/public/app/projects-view.mjs).
// 803: their loading, attaching and detaching in the page (server/public/app/projects-ui.js).
// 804: the dots beside the scrollbar and their refresh while a reply grows (server/public/app/transcript-rail.mjs).
// 805: cards filed under their project slice when made (server/migrations/0047-project-filings.mjs).
// 806: project_changed events from a project's writes (server/services/project-changed-events.mjs).
// 807: a slice's sessions and cards, read (server/services/project-filings.mjs).
// 808: the project note on a session's first prompt (server/services/project-session-hint.mjs).
// 809: the table of project moves (server/migrations/0048-project-moves.mjs).
// 810: a project moved to a paired relay (server/services/project-move.mjs).
// 811: a project's page, read (server/services/project-page.mjs).
// 812: a project's sessions and cards on the paired relays (server/services/project-activity.mjs).
// 813: a project's page, built (server/public/app/project-page-view.mjs).
// 814: a project's page, loaded and acted on (server/public/app/project-page-ui.js).
// 815: the hold on an agent's new session in a paused project (server/services/project-pause-hold.mjs).
// 816: a project's settings and its home relay, checked (server/services/project-settings.mjs).
// 817: the settings fold, built (server/public/app/project-settings-view.mjs).
// 818: the settings fold, saved, moved and resolved (server/public/app/project-settings-ui.js).
// 819: a project import's tool side, state rule and Inbox card (server/services/project-import.mjs).
// 820: a project import's start and its fixed prompt (server/services/project-import-start.mjs).
// 821: the import's form check and card words, without DOM (server/public/app/project-import-view.mjs).
// 822: New Chat's import mode and its refusal note (server/public/app/project-import-ui.js).
// 823: the import session's read-only hold, shared by the Claude and Copilot workers (shared/import-session-guard.mjs).
// 824: a move's offer on the relay it goes to, until its person accepts or refuses (server/services/project-move-offer.mjs).
// 825: the table of those offers, and the moves' note and lease (server/migrations/0049-project-move-offers.mjs).
// 826: the project warnings, computed on read and told once (server/services/project-warnings.mjs).
// 827: the drift watch of verified commits (server/services/project-drift-watch.mjs).
// 828: a project's usage per slice, milestone and week (server/services/project-usage.mjs).
// 829: the tables of that usage (server/migrations/0050-project-usage.mjs).
// 830: the owner's standing rules in a session's prompts (server/services/project-rules.mjs).
// 831: the owner's Inbox card for a rule an agent proposed (server/services/project-rule-card.mjs).
// 832: a session's line asked of the relay that created it (server/services/project-lineage.mjs).
// 833: a message's attachment list, its merge and its summary (server/services/message-attachments.mjs).
// 834: @file: and @folder: reference tokens in a message's text (server/services/reference-tokens.mjs).
// 835: the upload store: upload files, their rows and the attachments built from them (server/services/upload-store.mjs).
// 836: the context command's text builders, the usage grid and context block (server/services/context-usage-text.mjs).
// 837: the question and board card formatters (server/services/relay-card-formatters.mjs).
// 838: the app shell and manifest builders (server/services/pwa-shell-pages.mjs).
// 839: the owner's Inbox card of commit checks still pending (server/services/project-commit-pending-card.mjs).
// 840: the owner's Reopen told to the sessions that worked on the slice (server/services/project-reopen-notice.mjs).
// 841: the owner's Inbox card of a proposed repository line (server/services/project-repo-card.mjs).
// 842: the file preview's pick of one picture source and srcset candidate (server/public/app/picture-source.mjs).
// 843: the workspace file types and preview helpers (server/services/workspace-file-types.mjs).
// 844: the drive and Linux root browsing helpers (server/services/drive-browsing.mjs).
// 845: the workspace file paths and metadata cache readers (server/services/workspace-files.mjs).
// 846: the workspace directory listing and tree snapshot (server/services/workspace-tree.mjs).
// 847: the workspace file watcher that keeps the metadata cache fresh (server/services/workspace-file-watcher.mjs).
// 848: the OpenAI provider settings and model discovery (server/services/openai-provider-settings.mjs).
// 849: the Claude provider settings, attribution and model discovery (server/services/claude-provider-settings.mjs).
// 850: the Claude Cloud credentials, client and services, built once (server/services/claude-cloud-provider.mjs).
// 851: the browser link's wire protocol and limits (shared/browser-link-protocol.mjs).
// 852: the browser link handshake's crypto (server/services/browser-link-crypto.mjs).
// 853: the browser link: pairing, links, the extension's socket (server/services/browser-link-service.mjs).
// 854: the table of linked browsers (server/migrations/0051-browser-links.mjs).
// 855: the browser link's pairing, Settings and revoke routes (server/routes/browser-link-routes.mjs).
// 856: Settings → Browser link (server/public/app/browser-link-settings.js).
// 857: three of the relay's settings, read and written (server/services/relay-setting-accessors.mjs).
// 858: the relay_tool action browser (server/services/browser-link-tool.mjs).
// 859: the browser screenshots kept for the agents (server/services/browser-screenshots.mjs).
// 860: the browser tab events, their subscriptions and their detail across relays (server/services/browser-tab-events.mjs).
// 861: the Cursor provider settings, dashboard token, allowances and model discovery (server/services/cursor-provider-settings.mjs).
// 862: the Grok provider settings, plan allowance and model discovery (server/services/grok-provider-settings.mjs).
// 863: the DeepSeek settings, balance and usage import services and attribution, built once (server/services/deepseek-provider.mjs).
// 864: the app settings: turn ceiling, sub-agent record retention, share path privacy and app name (server/services/app-settings.mjs).
// 824 since 2026-12-09: KaTeX ships its woff2 fonts only (40 entries fewer); the ceiling follows it down.
// 825: the merged mark on a slice (server/migrations/0052-project-slice-merged.mjs).
// 826: the plan stubs, their counter and the project's stub floor (server/migrations/0053-project-plan-stubs.mjs).
// 828: the chat bots' tables (server/migrations/0054-bots.mjs) and the Telegram Bot API client (shared/telegram-api.mjs).
// 832: the bots' poller and linking (server/services/telegram-bot-service.mjs, server/services/telegram-bot-wiring.mjs,
// server/repositories/bot-repository.mjs, server/routes/bot-routes.mjs).
// 833: the header's ✕ that closes Projects, the Inbox, Status and Media (server/public/app/view-close-button.mjs).
// 834: drag and drop on a project's page (server/public/app/project-page-drag.mjs).
// 836: Settings → Bots (server/public/app/bots-settings.js, server/public/app/bots-settings-view.mjs).
// 839: the bots' outbound notices (server/migrations/0055-bot-messages.mjs,
// server/repositories/bot-message-repository.mjs, server/services/telegram-bot-outbound.mjs).
// 840: the bots' webhook route (server/routes/telegram-webhook-routes.mjs).
// 841: what the linked chat sends to a bot (server/services/telegram-bot-inbound.mjs).
// 844: a conversation's bots in its row menu (server/repositories/bot-session-link-repository.mjs,
// server/public/app/bot-session-menu.mjs, server/public/app/conversation-list-feedback.mjs).
// 846: code moved out so the line ceilings could go down (server/services/provider-refresh-secrets.mjs,
// server/services/remote-relay-list-page.mjs).
// 847: old live chats keep their provider's former default model (server/migrations/0056-old-chat-models.mjs).
// 848: the kill guard (shared/process-kill-guard.mjs).
// 849: the session worker's launch environment (server/services/session-worker-launch-env.mjs).
// 850: the session worker's launch (server/services/session-worker-spawn.mjs).
// 851: the OpenAI empty-chat model rebind (server/services/provider-rebind.mjs).
// 852: the bound provider CLI paths in config.json (server/services/cli-binary-config.mjs).
// 853: the queued relay restart's wiring (server/services/relay-restart-control.mjs).
// 854: the host activity and suspend (server/services/host-activity.mjs).
// 855: the share viewers' presence (server/services/shared-viewer-presence.mjs).
// 885 since 2026-12-17: headroom. The pack had reached the ceiling (855
// entries), so the next shipped file would have failed this test, and
// nothing in it can go: every entry is runtime code, a browser library the
// page loads, its licence, the vendor manifest or a file the relay or its
// settings page points to. 30 entries is about ten days of new modules at
// the pace since 2026-11-23 (781 to 855); raise it again, with its reason,
// when the count comes near.
// 920 since 2026-12-17: the pipelines (the run engine's services and the
// Pipelines view's modules) took the pack to 890; 30 entries of headroom again.
// 960 since 2026-12-18: the rest of 0.9.45, counted from its branches (new
// shipped files, and the bytes they and the changed files add) and the plan:
// - the pack with fan-out and join, measured: 890 entries, 15,058,724 bytes;
// - the pipeline triggers: 7 files, 85 KB;
// - the pipeline rights and relay_tool actions: 2 files, 77 KB;
// - a paired relay's project page, opened and edited here: 5 files, 73 KB;
// - the pipeline's project link: 1 file, 24 KB;
// - a paired relay's projects attached to groups here: 1 file, 9 KB so far;
// - the executors' migration (0063): 1 file, 7 KB;
// - the relay's secret store migration (0064): 1 file, 4 KB;
// - the remaining 0.9.45 slices (est.): about 30 files, 450 KB.
// - remote pipeline calls (2026-12-19): 4 files, 81 KB, measured: 964 entries,
//   16,258,886 bytes; 984 since then, 20 of headroom.
// That is about 940 entries; 20 of headroom.
// 985: the paired relays' wiring (server/services/remote-relay-wiring.mjs).
// 986: the SSH and Cloudflare tunnels' wiring (server/services/relay-tunnels.mjs).
// 987: the preview lane's wiring (server/services/preview-lane.mjs).
// 988: the turn recovery's wiring (server/services/turn-recovery-wiring.mjs).
// 989: the worker socket's delivery (server/services/worker-socket-delivery.mjs).
// 990: the dead-worker detection (server/services/dead-worker-detection.mjs).
// 991: the worker replacement's wiring (server/services/worker-replacement-wiring.mjs).
// 992: the claim checks (server/services/worker-claim-checks.mjs).
// 993: the worker socket's wiring (server/services/worker-socket-wiring.mjs).
// 994: the pending rows' worker primer (server/services/pending-worker-priming.mjs).
// 995: the stale-turn sweep (server/services/stale-turn-sweep.mjs).
// 996: the storage hold (server/services/storage-hold.mjs, its route module
//   and the GitHub token resolver it made room for in the runtime).
// The workers' finished-turn store and their continuation registration
// (shared/worker-runtime/finished-turns.mjs, continuation-registration.mjs)
// came in under it: 992 entries on 2026-12-22.
// 999: relay delivery (migration 0074, the turn-started route and ledger,
// the relay-event delivery helpers and subscription shape, and the workers'
// turn-start reporter, shared/worker-runtime/turn-started.mjs).
// 1005: the session tool selection: its model (shared/session-tools.mjs), its
// storage and defaults (server/services/session-tools-service.mjs), the
// Settings → Tools routes (server/routes/tools-settings-routes.mjs) and its
// migration (0075): 1003 entries, 2 of headroom.
// 1008: the storage hold (server/services/storage-hold.mjs, its route module
// and the GitHub token resolver it made room for in the runtime): 1006
// entries, 2 of headroom.
// 1012: the tool selection's UI (server/public/app/session-tools-view.mjs,
// tools-settings-ui.js, session-tools-tab.js): 1010 entries, 2 of headroom.
// 1016: the storage hold's signals and bar (server/services/
// storage-hold-signals.mjs, server/public/app/storage-hold-ui.js), the session
// tool gate (server/services/session-tool-gate.mjs) and the safe folders
// (shared/claude-safe-folders.mjs): 1014 entries, 2 of headroom.
// 1018: agents' tools on create_session and update_session (server/services/
// remote-relay-session-settings.mjs, and shared/remote-relay-groups.mjs,
// which made room for them in the contract): 1016 entries at the ceiling.
// 1019: the Copilot worker's tool selection (server/copilot-worker/copilot-session-tools.mjs).
// 1023: a pipeline's own scripts: their migration (0076), repository,
// service and routes (server/routes/pipeline-stored-script-routes.mjs),
// 4 new files.
// 1024: running a pipeline's own scripts: the program finding and the
// scripts folder of a step (server/services/pipeline-script-files.mjs),
// 1 new file.
// 1025: the pipeline editor's Scripts tab (server/public/app/
// pipeline-script-editor.mjs), 1 new file.
// 1027: where a new milestone or slice goes (server/services/project-placement.mjs,
// server/public/app/project-placement-settings.js), 2 new files.
// 1028: New Chat's cloud suggestion list entries (server/public/app/
// new-chat-cloud-suggest-list.mjs), split out of journal-view.js, 1 new file.
// 1029: which sessions an agent token may change itself (server/services/
// agent-session-reach.mjs), 1 new file.
// 1030: the relay's own stalls (server/services/relay-stall-clock.mjs), 1 new file.
// 1033: Settings → Security → Direct prompts from host scripts (server/services/
// cli-direct-send-setting.mjs, server/routes/cli-direct-send-routes.mjs,
// server/public/app/cli-direct-send-settings.js), 3 new files.
// 1034: which open of a session counts during the page's start (server/public/app/
// conversation-open-order.mjs), split out of journal-view.js, 1 new file.
// 1035: the own sends a chat's open checks against (server/public/app/
// own-sends-since-open.mjs), kept out of journal-view.js, 1 new file.
// 1036: a description per relay secret (server/migrations/
// 0077-relay-secret-description.mjs), 1 new file.
// 1037: Markdown in the bots' replies as Telegram formatting (shared/
// telegram-markdown.mjs), 1 new file.
// 1040: a bot link's mode and relay_tool notify (server/migrations/0078-bot-link-mode.mjs,
// server/services/telegram-bot-notify.mjs, shared/remote-relay-notify.mjs), 3 new files.
// 1041: the canvas's line routing (server/public/app/pipeline-layout.mjs), 1 new
// file; its timing bench lives in scripts/ and is not packed.
// 1042: where Arrange+ puts the segments (server/public/app/pipeline-place.mjs),
// 1 new file.
// 1043: the bot_message_received event (server/services/bot-message-events.mjs), 1 new file.
// 1046: a slice's own target branch (server/migrations/0079-project-slice-target.mjs,
// server/services/project-slice-target.mjs) and the project refusals' statuses
// moved out of project-service.mjs (server/services/project-error-status.mjs), 3 new files.
// 1051: the idle stop and keep awake (server/migrations/0080-conversation-keep-awake.mjs,
// server/services/idle-worker-stop-service.mjs, server/public/app/idle-worker-stop-setting.mjs,
// idle-worker-stop-settings-ui.mjs, keep-awake-control.mjs), 5 new files.
// 1052: the project actions' argument checks moved out of the relay_tool contract
// (shared/remote-relay-project-args.mjs), 1 new file.
// 1053: the session reads' worker field, with the recycle's hold, moved out of the
// relay dispatcher (server/services/remote-relay-session-workers.mjs), 1 new file.
// 1068: the model bridge for the OpenAI API and Gemini workers (server/model-bridge/
// adapters, anthropic-errors, bridge-adapter, bridge-claude-backend, bridge-cli-env,
// bridge-models, bridge-paths, bridge-server, bridge-session-cleanup,
// bridge-session-worker, echo-bridge-adapter (since a test fixture, out of the pack), signature-carriage, stream-assembler;
// server/services/model-bridge-launch.mjs, model-bridge-settings-service.mjs;
// shared/model-bridge-pricing.mjs, model-bridge-providers.mjs), 17 new runtime
// modules, less the 2 dead modules removed (provider-routing, windows-terminal-launcher).
// 1069: the slice warning dismiss service (server/services/project-warning-dismiss.mjs),
// 1 new file, merged next to the model bridge.
// The move to pnpm (merged after) ships no new file; its lock and settings stay in
// the checkout.
// 1079 since 2026-12-25: the Google AI plan host for agy (shared/gemini-plan.mjs;
// server/gemini-plan/agy-acp-probe.mjs, agy-args.mjs, agy-binary.mjs, agy-env.mjs,
// agy-launch.mjs, agy-login-service.mjs, agy-paths.mjs, agy-scrub.mjs,
// gemini-plan-settings-service.mjs), 10 new files.
// The OpenAI provider (S2) on the model bridge, 19 new files
// (server/agent-sdks/openai/entry.mjs, pin.json, pin-lock.json; server/model-bridge/
// bridge-levers, openai-api-backend, usage-ledger, openai/openai-adapter,
// openai-transport, responses-request, responses-stream; server/public/app/
// new-chat-provider-help.mjs, openai-api-settings-ui.js; server/routes/
// model-bridge-settings-routes; server/services/agent-sdks-in-use,
// model-bridge-model-catalog, model-bridge-provider, plan-usage-model-bridge;
// shared/model-bridge-catalogs, openai-api-models), less the echo adapter, now a
// test fixture: +18, 1087 entries on its own branch.
// 1097 since 2026-12-25: S2 merged with G1 (and P4, which packs no new file):
// 1097 entries, 17,705,772 bytes measured.
// 1087 since 2026-12-25 (G2): the Gemini (Google AI plan) worker over agy ACP
// (server/gemini-plan-worker/: agy-host-interface, gemini-plan-agent, -models,
// -normalizer, -session-worker, -steering, -turn-runner, -usage), 8 new files on
// top of the host; measured 1087 entries, 17,657,816 bytes.
// 1090 since 2026-12-25 (G3): the gemini-plan worker's relay tools and
// permissions (server/gemini-plan-worker/gemini-plan-tools.mjs, -permissions,
// -tool-hooks), 3 new files on top of G2; measured 1090 entries, 17,688,851 bytes.
// 1108 since 2026-12-25 (G3 with S2): the Gemini (Google AI plan) host, worker
// and tools (G1, G2, G3) merged with S2; measured 1108 entries, 17,808,962 bytes
// (94.4 % of 18 MiB).
// 1112 since 2026-12-26 (CODEX-C0): the Codex pin (server/agent-sdks/codex/:
// pin.json, pin-lock.json, entry.mjs) and its allow-list (shared/openai-codex.mjs),
// 4 new files; the binaries come from the agent-SDK store, never the pack.
// Measured 1112 entries, 17,833,472 bytes.
// 1118 since 2026-12-26 (CODEX-C1): the Codex host side (server/openai-codex/:
// codex-binary, -config, -env, -launch, -paths) and the loopback Responses tap
// (server/model-bridge/responses-tap.mjs), 6 new files; measured 1118 entries,
// 17,883,213 bytes.
// 1126 since 2026-12-26 (CODEX-C2): the Codex worker core
// (server/openai-codex-worker/: app-server-client, codex-approvals, -errors,
// -normalizer, -session-worker, -turn-runner, -usage) and the shared main guard
// (shared/worker-runtime/is-main-module.mjs), 8 new files; measured 1126
// entries, 17,976,661 bytes (95.2 % of 18 MiB).
// 1127 since 2026-12-26 (CODEX-C3): Codex's background commands and
// sub-agents (server/openai-codex-worker/codex-lingering.mjs), 1 new file;
// measured 1127 entries, 17,992,182 bytes (95.3 % of 18 MiB).
// 1129 since 2026-12-26 (CODEX-C2 fix): plan mode's command allow-list
// (server/openai-codex-worker/codex-plan-commands.mjs) and Codex's sandbox
// self-test (server/openai-codex/codex-sandbox-check.mjs), 2 new files;
// measured 1129 entries, 18,011,455 bytes (95.4 % of 18 MiB).
// 1134 since 2026-12-26 (CODEX-C4, new files): the Codex worker routes
// (server/routes/openai-codex-worker-routes.mjs), its launch descriptor and
// Settings state (server/openai-codex/codex-worker-launch, -settings-state), the
// spend-cap seam (server/openai-codex-worker/codex-spend-cap.mjs) and the
// bridge-chats flag (shared/openai-bridge-chats.mjs), 5 new files; measured
// 1134 entries, 18,032,137 bytes (95.5 % of 18 MiB).
// 1115 since 2026-12-25 (G4): gemini-plan wired into the relay and the page
// (server/gemini-plan/gemini-plan-provider, server/services/gemini-plan-launch,
// server/routes/gemini-plan-settings-routes, -worker-routes; server/public/app/
// gemini-plan-settings-ui.js, gemini-plan-picker, new-chat-payloads), +7;
// measured 1115 entries, 17,883,551 bytes (94.7 % of 18 MiB).
// 1125 since 2026-12-26 (S3): the Gemini API provider on the model bridge
// (server/agent-sdks/gemini/entry.mjs, pin.json, pin-lock.json; server/model-bridge/
// gemini/gemini-adapter, gemini-request, gemini-stream, gemini-transport;
// server/public/app/gemini-api-settings-ui.js, model-bridge-kinds; shared/
// gemini-api-models), +10; @google/genai installs on demand and is not packed.
// Measured 1125 entries, 17,973,625 bytes (95.2 % of 18 MiB; +85,460 on work/main
// 8d45349b, 1115 entries, 17,888,165 bytes).
// 1120 since 2026-12-26 (pipelines maintainer, model, cases and actions, merged
// with G4): its migration, the maintainer service and cases module, the shared
// fence and the graph comparison, +5; measured 1120 entries, 17,982,286 bytes.
// 1130 since 2026-12-26 (merge of S3 and the pipelines maintainer chain): +10 and +5
// on 1115. Measured 1130 entries, 18,085,902 bytes (95.8 % of 18 MiB).
// 1161 since 2026-12-26 (CODEX-C4, merged on work/main b1f6adc7): the Codex
// worker of CODEX-C0..C4, 31 packed files, on main's 1130: the worker, its
// launch, tap and SDK pin (C0..C3, 26), the provider for the routes
// (server/openai-codex/codex-provider.mjs), Settings → Providers → OpenAI API's route
// (server/routes/openai-codex-settings-routes.mjs), the picker and the Settings
// UI (server/public/app/openai-codex-picker.mjs, openai-codex-settings-ui.js)
// and the binding lookup (shared/provider-routing.mjs). Measured 1161 entries,
// 18,343,493 bytes (97.2 % of 18 MiB).
// The CHANGELOG cut (PACK-CHANGELOG-TRIM, merged right after) keeps the
// count: the cut copy is still one entry.
// 1165 since 2026-12-26 (G5, merged with CODEX-C4): the Gemini plan usage card
// and limit pause (shared/gemini-plan-limit.mjs, server/gemini-plan/
// agy-usage-check.mjs, server/services/plan-usage-gemini-plan.mjs,
// server/public/app/plan-usage-actions.mjs), +4 on 1161; measured 1165 entries, 18,373,405 bytes (97.3 % of 18 MiB).
// Still 1165 with the Codex usage card (CODEX-S4): +1 server/services/plan-usage-codex-plan.mjs,
// −1 by moving the spend-cap seam (codex-spend-cap.mjs) into server/openai-codex-worker/codex-usage.mjs.
// 1175 since the 0.9.49 final cut: measured 1165 entries on the merged tree, +10.
// 1195 since 2026-12-27 (0.9.50 MCP, the servers branch r9 on work/main c8d2bfe0):
// the registry, the gateway (server/services/mcp-gateway/), the secret refs,
// the session toggle and the Claude wiring, measured 1180 entries,
// 18,447,832 bytes; +15 for the rest of 0.9.50. DS-SEARCH-PRICE's migration
// (server/migrations/0083-deepseek-free-searches.mjs, +1) is one of those 15.
// 1219 since int/0951 batch 2+3 (graceful stop, the pipeline engine and
// placeholders, the Codex plan sandbox, the organizer agents, MS6 step MCP
// with the stdio slice and tool pinning, agents managing MCP servers):
// measured 1219 entries, +26 new files on 82e131d8.
// 1221 since the int/0951 final batch (MS8 legacy SSE, release groups on
// the Projects page): measured 1221 entries, +2 new files on 7c715a39.
const MAX_ENTRIES = 1221;
// 6.25 MiB until 2026-10-07; the pinned messages and the fullscreen file
// viewer (seven small modules) took the unpacked size to 6.27 MiB. 6.5 MiB
// until 2026-10-11; the sub-agent records, the event subscriptions and
// their reach across paired relays took it to 6.54 MiB. 6.75 MiB until
// 2026-10-13; the same four changes together took it to about 6.9 MiB. 7 MiB
// until 2026-10-16; share management took it to 7.02 MiB. 7.25 MiB until
// 2026-10-17; the task console took it to 7.31 MiB. 7.5 MiB until
// 2026-10-19; the same two changes took it to 7.48 MiB, too close to keep.
// 7.75 MiB until 2026-10-21; the take-over of earlier databases, the
// install-time copy, the lock checks and the 0.9.14 changelog took it just
// over 7.75 MiB (8,126,967 bytes). 8 MiB until 2026-10-24; the DeepSeek
// provider's settings, discovery and catalogue took it to 8,401,377 bytes.
// The Claude API provider took it to 8,819,122 bytes, the rest of the Claude
// API work to 8,971,493 (8.56 MiB): about 0.44 MiB left under 9 MiB. 9 MiB
// until 2026-10-30; 0.9.20 released at 9,372,499 bytes (99.31 % of it), the
// worker recycle took it to 9,427,816 (99.9 %), and its fix round would have
// gone over. 9.5 MiB
// until 2026-11-07; the 0.9.22 work took it to 9,894,346 bytes (99.3 %), and
// the model refresh (the model maps, the refresh ledger, the background check
// and their Select Models and Settings parts) to 9,982,126, just over. 10 MiB
// leaves room for the fixes that follow; the pins folders of the agent SDKs
// installed on demand (three lockfiles, about 70 KB) take a part of it. The
// SDKs themselves left the install, which is far smaller for it: this ceiling
// counts only OAR's own files. 10.5 MiB since 2026-11-08: the image work
// (agent images, previews, and next the cost and presets) took it to
// 10,528,735 with previews; about 150 KB more is expected for the cost part.
// 11 MiB since 2026-11-11: agent auth took it to 10,894,931 (98.9 % of
// 10.5 MiB), and the peer keys that follow it would go over. 12 MiB since
// 2026-11-12: 0.9.27 features (auth, peer keys, security UI); 99.0 % at
// 11 MiB (11,414,620 bytes). 14 MiB since 2026-11-23: server/public/vendor
// adds about 1.6 MB (KaTeX's fonts are 1.2 MB of it), 13,177,404 bytes in all.
// 14.5 MiB since 2026-12-08: the browser link (pairing, the extension's
// socket, the relay_tool action browser, screenshots, Settings) took it to
// 14,688,300 bytes; its events, the cross-relay route and docs follow.
// 16.5 MiB since 2026-12-18: the pipelines with fan-out took it to
// 15,058,724 bytes (99.0 % of 14.5 MiB), and the rest of 0.9.45 (the slices
// listed at MAX_ENTRIES) adds about 0.73 MB: about 15.8 MB in all.
// 17 MiB since 2026-12-24: 0.9.47 left it at 99.9 % of 16.5 MiB, and Arrange+'s
// placement (pipeline-place.mjs, 25 KB) took it to about 17.32 MB; the idle
// stop and keep awake add about 30 KB.
// 18 MiB since 2026-12-25: the provider adapters; Gemini and its image sessions
// follow. The OpenAI provider took it to 17,617,422 bytes (98.8 % of 17 MiB, 119,709
// bytes of it the provider), and the rest of 0.9.49 brings it nearer the cap.
// Measured 18,086,334 bytes with work/main 0729affb merged (95.8 %), of it
// 516,906 the full CHANGELOG.md. Since 2026-12-26 the release pack ships the
// cut copy (134,249 bytes, 382,657 less) and this ceiling counts that copy
// (shippedUnpackedSize): 17,703,677 bytes, 93.8 % of 18 MiB.
// 18,276,613 bytes at the 0.9.49 final cut (18 MiB before): measured 18,276,603
// shipped bytes on the merged tree (the cut CHANGELOG.md, 139,738 bytes), +10.
// 18,343,177 bytes since the 0.9.49 changelog fix: measured 18,277,641 shipped
// bytes (the cut CHANGELOG.md, 140,776 bytes), + 64 KiB.
// 18,612,000 bytes since 2026-12-27 (0.9.50 MCP, with the entry ceiling 1195):
// measured 18,447,832 shipped bytes on the servers branch r9 (work/main c8d2bfe0
// plus MCP), + about 160 KiB for the rest of 0.9.50; still under 18 MiB.
// 18,627,000 bytes at the 0.9.50 final cut: 18,625,002 shipped bytes (the
// bridge renewal +1,509 in server/mcp/oar-mcp-bridge.mjs, the 0.9.50 entry
// +11,953 in the cut CHANGELOG.md, now 152,729 bytes), + 1,998.
// 18,717,000 bytes since int/0951 batch 1 (proj-move, the pipeline engine split
// with the untrusted marks, AGY-SCRUB-WHOLE-PART, the pipeline organizer):
// measured 18,715,750 shipped bytes and 1193 entries (+90,774 and +8 on
// 49dbdcad), + 1,250.
// 19,107,000 bytes since int/0951 batch 2+3 (the same lanes as the entries):
// measured 19,106,230 shipped bytes (+390,015 on 82e131d8), + 770.
// 19,163,800 bytes since the int/0951 final batch (MS8 legacy SSE, lane B's
// owner gate, PROJ-DEPS, release groups on the Projects page, E3 exec-marks,
// read_run fan-out errors, the 0.9.51 changelog cut): measured 19,162,866
// shipped bytes (+56,636 on 7c715a39), + 934.
// 19,173,600 bytes since the release close gate and the switch-off card's
// snapshots, agent saves, clip notice and callee hold
// (project-release-groups.mjs, project-service.mjs, pipeline-service.mjs and
// the 0.9.51 changelog lines): measured 19,172,674 shipped bytes (+9,623 on
// c82054b9), + 926.
const MAX_UNPACKED_BYTES = 19_173_600;

const FORBIDDEN = [
  { name: 'config file', pattern: /(^|\/)config\.json$/ },
  { name: 'database', pattern: /\.db(-wal|-shm)?$/ },
  { name: 'env file', pattern: /(^|\/)\.env/ },
  { name: 'test file', pattern: /\.(test|spec)\.mjs$/ },
  { name: 'test harness', pattern: /-test-harness\.mjs$/ },
  { name: 'test fixture module', pattern: /-test-fixtures\.mjs$/ },
  { name: 'test fixture', pattern: /(^|\/)fixtures\// },
  { name: 'server data', pattern: /^server\/(data|logs|backups)\// },
  { name: 'upload payload', pattern: /^server\/uploads\/(?!README\.md$)./ },
  { name: 'repo test tree', pattern: /^tests\// },
  { name: 'docs/screenshots', pattern: /^docs\// },
  { name: 'playground', pattern: /^playground\// },
  { name: 'secret-shaped file', pattern: /(token|secret|credential|apikey|api-key)[^/]*\.(json|txt|pem|key)$/i },
];

/** The unpacked size of the release tarball: the dry run's, with the cut changelog. */
function shippedUnpackedSize(pack) {
  const full = pack.files.find((f) => f.path === CHANGELOG);
  assert.ok(full, `the pack list has no ${CHANGELOG}`);
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const cut = Buffer.byteLength(trimChangelog(fs.readFileSync(path.join(repoRoot, CHANGELOG), 'utf8'), manifest));
  return pack.unpackedSize - full.size + cut;
}

function readPackList() {
  // On win32 npm is npm.cmd, which execFileSync only resolves through a shell;
  // the arguments are static strings, so shell interpolation has nothing to bite.
  const raw = execFileSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    shell: process.platform === 'win32', // host-platform: npm.cmd needs a shell; this test really invokes the host npm
    // npm pack --json still writes human noise to stderr; stdout is the JSON.
  });
  const pack = firstPackResult(JSON.parse(raw));
  assert.ok(pack?.files?.length, 'npm pack returned no file list');
  return pack;
}

// npm 11 prints an array of packs, npm 12 an object keyed by package name.
function firstPackResult(parsed) {
  return Array.isArray(parsed) ? parsed[0] : Object.values(parsed || {})[0];
}

test('the pack list is read from npm 11 and npm 12 output alike', () => {
  const pack = { name: '@oar-sh/oar', files: [{ path: 'package.json' }] };
  assert.equal(firstPackResult([pack]), pack);
  assert.equal(firstPackResult({ '@oar-sh/oar': pack }), pack);
});

test('npm tarball contains no secrets, state, or tests, and stays lean', () => {
  const pack = readPackList();
  const paths = pack.files.map((f) => String(f.path));

  const violations = [];
  for (const file of paths) {
    for (const rule of FORBIDDEN) {
      if (rule.pattern.test(file)) violations.push(`${file} (${rule.name})`);
    }
  }
  assert.deepEqual(violations, [], `forbidden entries in the npm tarball:\n${violations.join('\n')}`);

  for (const required of ['bin/oar.js', 'server/server.js', 'README.md', 'CHANGELOG.md', 'LICENSE', 'package.json']) {
    assert.ok(paths.includes(required), `tarball is missing ${required}`);
  }
  // The browser libraries the page loads from this relay, not from a CDN:
  // every file the vendor manifest lists, and the manifest itself.
  const vendorManifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'server/public/vendor/manifest.json'), 'utf8'));
  assert.ok(vendorManifest.files.length > 0, 'the vendor manifest lists no files');
  for (const entry of [{ package: '.', version: '', path: 'manifest.json' }, ...vendorManifest.files]) {
    const rel = entry.package === '.' ? 'manifest.json' : `${entry.package}@${entry.version}/${entry.path}`;
    assert.ok(paths.includes(`server/public/vendor/${rel}`), `tarball is missing server/public/vendor/${rel}`);
  }
  // The pins the relay installs the agent SDKs (and koffi) from.
  for (const required of [
    'server/agent-sdks/claude/pin.json', 'server/agent-sdks/claude/pin-lock.json', 'server/agent-sdks/claude/entry.mjs',
    'server/agent-sdks/cursor/pin.json', 'server/agent-sdks/cursor/pin-lock.json', 'server/agent-sdks/cursor/entry.mjs',
    'server/agent-sdks/cursor/entry-sqlite.mjs',
    'server/agent-sdks/koffi/pin.json', 'server/agent-sdks/koffi/pin-lock.json', 'server/agent-sdks/koffi/entry.cjs',
  ]) {
    assert.ok(paths.includes(required), `tarball is missing ${required}`);
  }
  // One npm manifest, the package's own: dependency scanners read every
  // package.json in a tarball, and a pins folder's would list the SDKs as
  // dependencies of OAR (the pins ship as pin.json and pin-lock.json).
  // A pack of the checkout has no shrinkwrap: only scripts/pack-release.mjs
  // writes one, into the release tarball (tests/npm-policy/packed-install.test.mjs).
  // pnpm's lock and settings are the checkout's, like package-lock.json was.
  const manifests = paths.filter((p) => /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/.test(p));
  assert.deepEqual(manifests, ['package.json'], `npm manifests besides the package's own:\n${manifests.join('\n')}`);
  // A checkout's test SDK folder (npm run test:sdks) never ships.
  assert.ok(!paths.some((p) => p === '.oar-test-sdks' || p.startsWith('.oar-test-sdks/')), 'tarball ships the test SDK folder');
  // The repository's npm settings are for development only, as is a checkout-local pnpm.
  assert.ok(!paths.some((p) => /(^|\/)\.npmrc$/.test(p)), 'tarball ships an .npmrc');
  assert.ok(!paths.some((p) => p.startsWith('.tools/')), 'tarball ships the checkout-local tools folder');
  // The Copilot CLI extension is gone: Copilot runs on the SDK worker.
  assert.ok(
    !paths.some((p) => p.startsWith('.github/')),
    'tarball ships files from .github/',
  );
  // A checkout's database backups (server/backups) never go into the package.
  const { files = [] } = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.ok(files.includes('!server/backups/'), 'package.json files must leave out server/backups/');
  // Developer documentation lives on GitHub, not in the package.
  for (const absent of ['server/README.md']) {
    assert.ok(!paths.includes(absent), `tarball ships ${absent}, which belongs on GitHub only`);
  }
  // No install script of OAR's own: npm 12 skips one the user did not
  // allow, and package scanners flag every package that has one. The SQLite
  // binding of a platform without a prebuilt one is built by OAR itself
  // (native-addon-build-service.mjs).
  const { scripts = {} } = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) {
    assert.equal(scripts[hook], undefined, `package.json must have no ${hook} script`);
  }

  assert.ok(
    pack.entryCount <= MAX_ENTRIES,
    `tarball grew to ${pack.entryCount} entries (ceiling ${MAX_ENTRIES}) — raise deliberately or trim 'files'`,
  );
  // The dry run packs the checkout with the full changelog; the release pack
  // (scripts/pack-release.mjs) ships the cut copy instead, so the ceiling
  // counts that copy's size in place of the full file's.
  const shipped = shippedUnpackedSize(pack);
  assert.ok(
    shipped <= MAX_UNPACKED_BYTES,
    `tarball grew to ${shipped} bytes unpacked (ceiling ${MAX_UNPACKED_BYTES})`,
  );
});
