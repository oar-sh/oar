/**
 * Size guard for source files. A source file should stay at or below
 * MAX_LINES; the files that are larger today are listed with a ceiling at
 * their current size. The test fails when a listed file grows past its
 * ceiling, an unlisted file crosses MAX_LINES, or a listed file is gone or
 * smaller than its ceiling: a file that shrinks has its ceiling lowered to
 * the new size in the same change, or removed once it is at or below
 * MAX_LINES. Never raise a ceiling to make this test pass: split the file
 * instead.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const MAX_LINES = 3000;

const CEILINGS = new Map([
  // The archive and unarchive fixes: +5 the dead-worker sweep's archived and Stop rows;
  // +13 a failed row's cards and Stops end in its failure; -4 the shared liveness probe;
  // -6 getOrCreateConversation's unreachable unarchive; +1 the unarchive wake's Claude API check;
  // +2 the imports re-pointed from messages-routes.mjs's re-exports.
  // The Copilot switch: -33 net from 9440. The empty-chat provider rebind
  // went (-129); the switch's CLI detector, the boot, ledger and usage gates,
  // the binding backstop, the claim fence and the launch checks came in.
  // -62 compacting a conversation moved to conversation-compaction-service.mjs.
  // -54: the PWA shell version moved to pwa-shell-version.mjs (-57); the
  // Copilot switch's checks at the worker launch and the worker replacement (+3).
  // -2: the registry reads conversation rows itself (liveness, titles).
  // +1: the socket delivery hands the project hint and standing rules on.
  // -785: the context command's text builders, the question and board card
  // formatters, the app shell and manifest builders, the message attachment
  // list, the reference tokens and the upload store moved to their own
  // modules in server/services/.
  // -848: the workspace file types, the drive and Linux browsing, the workspace
  // file paths and metadata cache, the workspace tree and the file watcher
  // moved to their own modules in server/services/.
  // -506: the OpenAI, Claude and Claude Cloud provider settings moved to server/services/.
  // -43: three settings' accessors moved to relay-setting-accessors.mjs (-54);
  // the browser link's service, routes, socket attach and shutdown (+11).
  // -439: the Cursor provider settings moved to cursor-provider-settings.mjs.
  // -302: the Grok provider settings moved to grok-provider-settings.mjs.
  // -39: the DeepSeek settings, balance and usage import services moved to deepseek-provider.mjs.
  // -81: the turn ceiling, sub-agent record retention, share path privacy and app name settings moved to app-settings.mjs.
  // -3: the Grok model refresh's set-up check moved to grok-provider-settings.mjs (-5); a Grok launch's saved xAI key and a note (+2).
  // -5: the Telegram bots are wired in telegram-bot-wiring.mjs (+4: import,
  // call, start, shutdown entry); the shutdown's dispose calls as one loop (-9).
  // -8: the refresh ledger's provider secrets read the environment's provider
  // keys (+3); they moved to provider-refresh-secrets.mjs with their five
  // setting key imports (-11).
  // -11: no default model at the launch, the claim or resolveRequestedModel.
  // -324: the worker launch environment, the launch, the OpenAI model rebind and the bound CLI paths' config accessors moved to their own modules in server/services/.
  // -298: the queued relay restart's wiring, the host activity and suspend and the share viewers' presence moved to their own modules in server/services/.
  // +1: the lifecycle routes get the project claims, which end with their session.
  // +2: message search runs in a worker thread (message-search-service.mjs: import, service; deps and shutdown on existing lines).
  // +13: the pipelines: their parts, the run engine's boot recovery and the
  // relay events' taps (+8), the Pipelines view's routes on the one pipeline
  // service and its pipelines_changed to the browsers (+5).
  // -208: the paired relays' wiring, the tunnels and the preview lane moved to their own modules in server/services/.
  // -929: turn recovery, dead-worker detection, the worker socket's delivery and wiring, worker replacement, the claim checks, priming and the stale-turn sweep moved to their own modules in server/services/.
  // -15: the GitHub token resolver moved to services/github-token-resolver.mjs, net of the storage hold's wiring (services/storage-hold.mjs).
  // -2: the stale sweep's interval comes with the sweep's import (services/relay-stall-clock.mjs keeps it), and the sweep takes it from there.
  // -2: the relay's own Copilot clients (the session import, the model discovery) share one client factory that gives their CLI the system TEMP back.
  // -17: the relay-question body sanitizers moved to services/relay-question-context.mjs (-25), and Gemini on the Google AI plan joined the binding chain, the model, the settings service, About, shutdown and compaction (+8).
  // -29: the ready banner's data moved to services/relay-tunnels.mjs (buildReadyBannerData), with the full tunnel host and LAN address.
  // -3: the Copilot billing denial read returns the stored fields by spread, with the new errorCode.
  // -5: the two GitHub token reads keep no fallback for a callback with neither a token nor an error (the resolver never gives one).
  // -4: the baseline headers (and HSTS) moved to services/file-serving.mjs applyBaselineHeaders, net of app.disable('x-powered-by').
  ['server/server-runtime.mjs', 4375],
  // -36: Select Models keeps no default model on; Grok's model save went.
  // +6: the Pipelines view (its import, open entry and view wiring).
  // -8: the preference write keeps its picks in conversation-preferences.mjs.
  // -3: a taken preference write is confirmed in conversation-preferences.mjs.
  // -1: after a refused or failed preference write the relay's values are read
  // back; the bookkeeping it replaces went (conversation-preferences.mjs).
  // -1: the keep-awake toggle shares the plan-only change listener.
  // -35: Select Models' Claude SDK, Cursor SDK, Grok, DeepSeek and Claude API rows
  // come from buildSelectionModelRows in model-refresh-ui.mjs (-87); the tabs of
  // Gemini (Google AI plan), Gemini API, OpenAI API and Codex came in (+52).
  // -40: the refresh's discovery-failure notices come from
  // modelDiscoveryFailureNotices in model-refresh-ui.mjs, which also reports
  // the Gemini (Google AI plan), Gemini API and OpenAI API refreshes.
  // -1: the 🧠 modal's thinking control follows the provider registry.
  // -12: the sign-in form's error text (resolveAuthErrorMessage) moved to api-client.js.
  // -23: the Claude account's join onto its usage card moved to plan-usage-view.mjs
  // (-27); the DeepSeek peak bar's minute tick, started and stopped with the usage modal (+4).
  // -79: the usage modal's kept report, its merge and the freshness rule moved to
  // plan-usage-cache.mjs.
  // -6: the i18n pass through t() (+23); Select Models' save of the Claude SDK,
  // Cursor, Grok, DeepSeek, Claude API and OpenAI tabs goes through one helper (-29).
  ['server/public/app/bootstrap.js', 6234],
  // -10: the rail's resize observer moved to transcript-rail.mjs.
  ['server/public/app/conversation-view.js', 5251],
  // -9: the BYOK session options and the switch's rebuild decision moved to
  // copilot-byok-provider.mjs (resolveByokSession, byokRebuildReason).
  // -2: the SDK generation went (1.0.113 or later only); the session options
  // are translated to their grouped names at the SDK call.
  // -14: relay_tool is on every session; no registration decision to wait for.
  // -8: a reply the relay cannot store is kept by the finished-turn store,
  // which took over the reply's own retry. -34: the continuation
  // registration's retry went to continuation-registration.mjs.
  ['server/copilot-worker/copilot-sdk-session-process.mjs', 5092],
  // +6 for the local-relay branch of mapRemoteError.
  // -346: relay_info and its catalogue shaping moved to remote-relay-info.mjs
  // (after relay_info's summary had taken it to 4697).
  // -155: the session groups (lookup, refusals, the groups right) moved
  // to remote-relay-group-gate.mjs.
  // -413: the reply, progress, cursor, clip and error-shape helpers moved to
  // remote-relay-replies.mjs.
  // +15: a session's project in create_session, update_session, list and
  // read, and the creator's lineage on a new session's origin; the logic is
  // in session-project-ref.mjs, what is here are its calls.
  // +17: the project actions' option and branch, counted in flight; the
  // actions are in project-tool.mjs.
  // +6: project_relay on create_session and update_session settled with the
  // paired relay first; the logic is in project-remote.mjs.
  // -53: the plan usage view moved to remote-relay-info.mjs (-62); the action
  // browser's delegation next to the project actions', its options, and
  // list_relays' and relay_info's browser counts (+9); the action is in
  // browser-link-tool.mjs.
  // -61: what a session is doing (state, tasks, a task's console facts) moved
  // to remote-relay-replies.mjs (-64); a paired relay's subscribe to the
  // browser tab events alone, like project_changed, with no card (+3).
  // +1: a paired target's "no such project" in its own words, not as an
  // older OAR; linking its session to a project kept here is in
  // session-project-ref.mjs and project-remote.mjs.
  // -6: a list_sessions page with scope all ends at a session group's end
  // (+6); the page cut moved to remote-relay-list-page.mjs (-12).
  // -14: create_session without a model mirrors this session's or is refused; no default model.
  // -1: the model check passes no default model along.
  // 0: list_relays' note for a bare relay is bareRelayNote in remote-relay-replies.mjs.
  // -7: the pipeline actions' delegation, the peer route's handler and the
  // pipeline scope of subscribe (+14); the actions are in pipeline-tool.mjs.
  // The Claude usage-limit state moved to remote-relay-info.mjs (-21).
  // -15: the pipeline executors' bootstrap-only create (+6) and a session's
  // pipeline step (+3); the new session's effort choice moved to
  // remote-relay-session-create.mjs (-24).
  // -15: a session's tools on create_session, update_session and the
  // session reads (+10); the settings list and the summary of what changed
  // moved to remote-relay-session-settings.mjs (-25).
  // -35: a stale worker's recycle hold on the session reads (+7); the
  // worker field moved to remote-relay-session-workers.mjs (-42).
  // -2: an inherited project link's settle with its paired home starts once
  // the session exists (+2; the logic is in session-project-inherit.mjs);
  // the plan-only warning's words moved to remote-relay-session-create.mjs (-4).
  // -5: a nested create_session is refused before the caller's context, the
  // target's reads and any card; the rule moved to remote-relay-session-create.mjs.
  // -17: Qwen Image over relay_tool; the per-provider image checks, the
  // version gate's words and the send-time cap refusal moved to
  // remote-relay-image-contract.mjs and remote-relay-image-cap.mjs.
  ['server/services/remote-relay-dispatcher.mjs', 3586],
  // -9: the quiet-turn watchdog went to claude-quiet-turn.mjs with what it grew
  // by (ending a silent turn, the bound on an interrupt the CLI ignores);
  // what is left here is its wiring.
  // -20: relay_tool is on every CLI; no registration decision to wait for.
  // -5: the continuation registration's retry went to
  // continuation-registration.mjs with what it grew by (the outage window).
  // -12: the tool selection's respawn (+22) went with the window respawn to
  // claude-delivery-respawn.mjs (-34): the decision, the delivery's record,
  // its one-time note and the resume choice.
  ['server/claude-worker/claude-session-process.mjs', 4531],
  // -8: the 🔥 toggle's DOM sync went to active-window-slider.mjs with the
  // window slider; what is left here is its wiring.
  // -28: the Claude API refusal note moved to project-import-ui.js, with New
  // Chat's import mode; what is here are the modal's hooks.
  // -19: the row flash and the list's announcement went to
  // conversation-list-feedback.mjs (-22); the row menu's bot entries come
  // from bot-session-menu.mjs (+3: two imports and the spread).
  // -43: New Chat preselects the last used model, else the first listed; no
  // provider default or image default model.
  // +1: opening a conversation stops when a pipeline editor's owner keeps its
  // unsaved changes.
  // -90: New Chat's provider and model rules went to provider-model-picker.mjs,
  // shared with the pipeline editor's Executor box.
  // +3: a row's pipeline pill (pipeline-active-pill.mjs builds it).
  // -3: New Chat's dialog closes once the new chat owns the composer (draft
  // and pickers, from the bootstrap answer when the list has no row), and a new
  // chat that does not load says why (+19); the cloud suggestion list's
  // entries moved to new-chat-cloud-suggest-list.mjs (-22).
  // -1: an open checks for own sends made while it read (own-sends-since-open.mjs,
  // +8), and its last stale-open check is the stillWanted it already had (-7).
  // -15: New Chat's payload loads moved to new-chat-payloads.mjs (-19), and
  // Gemini on the Google AI plan joined the picker's and readiness's inputs (+4).
  ['server/public/app/journal-view.js', 3534],
]);

const SOURCE_DIRS = ['server/', 'shared/', 'bin/'];
const SOURCE_FILE_RE = /\.(mjs|js)$/;
// Tests, their harnesses and fixtures are not source; the package excludes
// the same patterns.
const NOT_SOURCE_RE = /(\.(test|spec)\.(mjs|js)$)|(-test-harness\.mjs$)|(-test-fixtures\.mjs$)|(\/fixtures\/)/;

// Tracked files only, so a local scratch file cannot fail the guard. Returns
// null when git cannot answer (no git on PATH, a source export without .git).
function listTrackedSourceFiles() {
  let listed = '';
  try {
    listed = execFileSync('git', ['ls-files', '-z', '--', ...SOURCE_DIRS], {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
  return listed
    .split('\0')
    .filter(Boolean)
    .filter((file) => SOURCE_FILE_RE.test(file) && !NOT_SOURCE_RE.test(file));
}

function countLines(text) {
  if (text.length === 0) return 0;
  const breaks = text.split('\n').length - 1;
  return text.endsWith('\n') ? breaks : breaks + 1;
}

test('source files stay within their size ceilings', (t) => {
  const files = listTrackedSourceFiles();
  if (files === null) {
    t.skip('git ls-files is unavailable');
    return;
  }
  assert.ok(files.length > 0, 'git ls-files listed no source files');

  const failures = [];
  const sizes = new Map();
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(path.join(repoRoot, file), 'utf8');
    } catch {
      continue;
    }
    const size = countLines(text);
    sizes.set(file, size);
    const ceiling = CEILINGS.get(file) ?? MAX_LINES;
    if (size > ceiling) {
      failures.push(`${file}: ceiling ${ceiling} lines, size ${size} lines`);
    }
  }
  for (const [file, ceiling] of CEILINGS) {
    const size = sizes.get(file);
    if (size === undefined) {
      failures.push(`${file}: ceiling ${ceiling} lines, but the file is not a tracked source file: remove its ceiling`);
    } else if (size < ceiling) {
      const fix = size > MAX_LINES ? `lower its ceiling to ${size}` : 'remove its ceiling';
      failures.push(`${file}: ceiling ${ceiling} lines, size ${size} lines: ${fix}`);
    }
  }

  assert.deepEqual(failures, [], `source files off their ceiling:\n${failures.join('\n')}`);
});
