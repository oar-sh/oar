// Which principal may call which API route (agent auth, §2.2).
//
// The owner token and browser sessions (the person) may call every route
// behind `auth`. This table says what the other principals may do:
//
//   agent  an agent token (OAR_AGENT_TOKEN): one session's, or the cli one
//   peer   a paired relay's key (`oarp1_…`, origin binding): exactly the
//          routes in REMOTE_RELAY_PEER_ROUTES (shared/remote-relay-contract.mjs)
//
// Values: 'allow', 'deny' (403 AUTH_PERSON_REQUIRED / REMOTE_RELAY_PEER_SCOPE) or
// 'row' (allowed past `auth`; the route decides per request, e.g. only the
// agent's own conversation, only a queued restart).
//
// Deny by default: a route missing here is person-only. `auth` looks routes
// up by method and Express pattern (`req.route.path`), and a test walks the
// router and fails on any route behind `auth` that is not listed, and on any
// listed route that no longer exists.

import { MODEL_BRIDGE_PROVIDER_TYPES } from './model-bridge-providers.mjs';

export const ROUTE_ACCESS = Object.freeze({ allow: 'allow', deny: 'deny', row: 'row' });
export const AUTH_ERROR_CODES = Object.freeze({
  personRequired: 'AUTH_PERSON_REQUIRED',
  // A paired relay's key outside its routes: the remote-relay code.
  peerScope: 'REMOTE_RELAY_PEER_SCOPE',
  crossSite: 'AUTH_CROSS_SITE',
  unauthorized: 'AUTH_REQUIRED',
  // A browser whose session cookie no longer counts (revoked, expired, or
  // the owner token it held was replaced).
  signedOut: 'AUTH_SIGNED_OUT',
  // A request with the session cookie but without the session's proof key
  // (X-OAR-Session-Proof): a page on another port of the host, which gets
  // the cookie but not the key, or a browser whose site data was cleared.
  sessionProof: 'AUTH_SESSION_PROOF',
  // A browser from before sessions (the owner token in its cookie): not
  // signed out, its page trades the cookie at POST /api/auth/session and
  // tries again.
  cookieUpgrade: 'AUTH_COOKIE_UPGRADE',
  // That trade, a second time within moments (another tab of the browser):
  // the first trade's session and key are on their way to the browser.
  upgradePending: 'AUTH_UPGRADE_PENDING',
  // A session's agent token used for another conversation (relay_tool).
  conversationMismatch: 'AUTH_CONVERSATION_MISMATCH',
  // An agent starting a session past relay_tool (and its rules).
  relayToolRequired: 'AUTH_RELAY_TOOL_REQUIRED',
  // A file capability (`k`) that is expired, for another file or another
  // session, or whose session was signed out: the page asks for a new one.
  fileCapability: 'AUTH_FILE_CAPABILITY',
  // The relay's own secrets, database or config: no file route serves them.
  protectedFile: 'FILE_PROTECTED',
  // An agent or step token on a request that did not come from this host
  // (a tunnel, a proxy, another machine): request-boundary.mjs isTrulyLocal.
  agentTokenRemote: 'AUTH_AGENT_TOKEN_REMOTE',
  // A relay pairing code (oarrc1_) pasted into sign-in: it is for Add a relay.
  pairCode: 'AUTH_PAIR_CODE',
});
export const AUTH_PAIR_CODE_MESSAGE = 'This is a pairing code. Paste it into Add a relay on the other relay.';
export const AUTH_PERSON_REQUIRED_MESSAGE = 'Only the person signed in to this relay can do this; an agent token is not enough. Ask the user to do it in the relay UI.';
export const AUTH_ANSWER_PERSON_REQUIRED_MESSAGE = 'Only the person can answer questions; ask them in the relay UI.';
export const AUTH_CROSS_SITE_MESSAGE = 'Refused: this request came from another site. Use the relay\'s own page.';
export const AUTH_SIGNED_OUT_MESSAGE = 'This browser was signed out. Sign in again with the relay token or a sign-in code.';
export const AUTH_SESSION_PROOF_MESSAGE = 'This browser is not signed in here (the session\'s key is missing). Sign in again with the relay token or a sign-in code.';
export const AUTH_COOKIE_UPGRADE_MESSAGE = 'This browser signed in before browser sessions: its page trades the cookie at POST /api/auth/session first.';
export const AUTH_UPGRADE_PENDING_MESSAGE = 'This browser\'s cookie was traded for a session a moment ago (another tab); its session key is on its way.';
export const AUTH_RELAY_TOOL_REQUIRED_MESSAGE = 'An agent starts a session with relay_tool create_session (relay "this"), where this relay\'s rules for agents apply: whether this session may start sessions, the number running, and the owner\'s Allow.';
// An agent token's own request for a session that is neither its own nor one
// it started (server/services/agent-session-reach.mjs): what to use instead.
const AGENT_SESSION_WAYS = Object.freeze({
  settings: [AUTH_ERROR_CODES.relayToolRequired, 'change its title, group or folder with relay_tool update_session (relay "this"), where this relay\'s rule for agents and the owner\'s Allow apply.'],
  archive: [AUTH_ERROR_CODES.relayToolRequired, 'archive it with relay_tool archive (relay "this").'],
  stop: [AUTH_ERROR_CODES.relayToolRequired, 'stop its turn with relay_tool stop (relay "this").'],
  billing: [AUTH_ERROR_CODES.relayToolRequired, 'switch its billing with relay_tool send and its provider argument (relay "this").'],
  person: [AUTH_ERROR_CODES.personRequired, 'this is the owner\'s, or the agent of that session or of the session that started it.'],
});
export const AGENT_SESSION_WRITE_KINDS = Object.freeze(Object.keys(AGENT_SESSION_WAYS));

// An agent token's own POST /api/message (server/services/agent-session-reach.mjs:
// agentMaySendDirectly): a prompt goes through relay_tool send.
export const AUTH_DIRECT_SEND_MESSAGE = 'An agent token prompts a session only with relay_tool send (relay "this" and the session\'s id), where this relay\'s rules for agents apply: the loop guard, the hop and rate limits, the ask-mode card and the model check. A session does not prompt itself. Nothing was sent.';

// The CLI token's (`oar agent-token`): the same way, or the person's switch.
export const AUTH_DIRECT_SEND_CLI_MESSAGE = 'The CLI token prompts a session with relay_tool send (relay "this" and the session\'s id), where this relay\'s rules for agents apply: the loop guard, the hop and rate limits, the ask-mode card and the model check. Or the person allows host scripts to prompt directly in Settings → Security → "Direct prompts from host scripts". Nothing was sent.';

/** The 403 body for an agent token's own send (`cli`: the CLI token's). */
export function agentDirectSendRefusal(sessionId, { cli = false } = {}) {
  const id = String(sessionId ?? '').replace(/[^\w.:-]+/g, '').slice(0, 80) || 'unknown';
  return { ok: false, code: AUTH_ERROR_CODES.relayToolRequired, session: id, error: cli === true ? AUTH_DIRECT_SEND_CLI_MESSAGE : AUTH_DIRECT_SEND_MESSAGE };
}

/** The 403 body for an agent token's write to a session it may not change directly. */
export function agentSessionRefusal(kind, sessionId) {
  const [code, way] = AGENT_SESSION_WAYS[kind] || AGENT_SESSION_WAYS.person;
  const id = String(sessionId ?? '').replace(/[^\w.:-]+/g, '').slice(0, 80) || 'unknown';
  return {
    ok: false,
    code,
    session: id,
    error: `Session ${id} is neither this agent's own session nor one it started: ${way} Nothing was changed.`,
  };
}
export const AUTH_FILE_CAPABILITY_MESSAGE ='This file link is no longer valid (expired, for another file, or its browser session was signed out). Open the file again.';
export const FILE_PROTECTED_MESSAGE = 'Refused: OAR\'s file routes never read, change, move or delete the relay\'s own secrets file, database or config, or a folder holding them.';
export const AUTH_AGENT_TOKEN_REMOTE_MESSAGE = 'Agent tokens work only from the relay\'s own host.';
export const AUTH_AGENT_FILE_ROUTES_MESSAGE = 'Agents use their own tools for files; these routes are the person\'s.';
export const AUTH_AGENT_TOKEN_HINT ='The relay token is no longer in the config; use OAR_AGENT_TOKEN';

// The peer column is enforced: a paired relay's key opens its routes only.
export const PEER_COLUMN_ENFORCED = true;

const A = ROUTE_ACCESS.allow;
const D = ROUTE_ACCESS.deny;
const R = ROUTE_ACCESS.row;

// [method, Express route pattern, agent, peer]
const TABLE = [
  // ── Reads: conversations, sessions, context, search, status, models, usage
  ['GET', '/api/conversations', A, A],
  ['GET', '/api/sessions', A, D],
  ['GET', '/api/conversation/:id', A, A],
  ['GET', '/api/context/:conversationId', A, D],
  ['GET', '/api/context', A, D],
  ['GET', '/api/search/messages', A, D],
  ['GET', '/api/status', A, A],
  ['GET', '/api/status/events', A, D],
  ['GET', '/api/models', A, A],
  ['GET', '/api/model-variants', A, D],
  ['GET', '/api/model-refresh-settings', A, D],
  ['GET', '/api/usage', A, A],
  ['GET', '/api/usage-limit', A, A],
  ['GET', '/api/image-usage', A, A],
  ['GET', '/api/about', A, D],
  ['GET', '/api/relay/identity', A, A],
  ['GET', '/api/relay/shutdown', A, D],
  ['GET', '/api/conversation/:conversationId/subagent/:subagentRunId', A, D],
  ['GET', '/api/conversation/:conversationId/background-task/:taskId/output', A, A],
  // A whole conversation's worker trail: the agent of that conversation only
  // (decided in the route); no paired relay.
  ['GET', '/api/conversation/:conversationId/worker-log', R, D],
  ['GET', '/api/media', A, D],
  ['GET', '/api/media/counts', A, D],
  ['GET', '/api/media/facets', A, D],
  ['GET', '/api/media/:id/content', A, D],
  ['GET', '/api/upload/:sha256/content', A, D],
  ['GET', '/api/generated-image/:conversationId/:messageId/:imageId/content', A, D],
  ['GET', '/api/generated-image/:conversationId/:messageId/partials/:fileName', A, D],
  ['GET', '/api/agent-sdks/status', A, D],
  ['GET', '/api/cli/status', A, D],
  ['GET', '/api/update/state', A, D],
  ['GET', '/api/host/suspend', A, D],
  ['GET', '/api/workspace-root/attribution', A, D],
  ['GET', '/api/claude-cloud/repos', A, D],
  ['GET', '/api/claude-cloud/branches', A, D],

  // ── Settings reads (relay_tool reads provider settings)
  ['GET', '/api/settings/openai', A, A],
  ['GET', '/api/settings/copilot', A, A],
  ['GET', '/api/settings/claude', A, A],
  ['GET', '/api/settings/grok', A, A],
  ['GET', '/api/settings/cursor', A, A],
  ['GET', '/api/settings/deepseek', A, A],
  ['GET', '/api/settings/claude-api', A, A],
  // The bridge providers' (model-bridge-settings-routes.mjs).
  ...MODEL_BRIDGE_PROVIDER_TYPES.map((kind) => ['GET', `/api/settings/${kind}`, A, A]),
  ['GET', '/api/settings/gemini-plan', A, A],
  ['GET', '/api/settings/openai-codex', A, A],
  ['GET', '/api/settings/codex-plan', A, A],
  // Qwen Image: no key in it; relay_info reads whether it is on (the POSTs stay the person's).
  ['GET', '/api/settings/qwen', A, A],
  ['GET', '/api/settings/claude-cloud', A, A],
  ['GET', '/api/settings/turn-ceiling', A, D],
  ['GET', '/api/settings/subagent-record-retention', A, D],
  ['GET', '/api/settings/share-path-privacy', A, D],
  ['GET', '/api/settings/background-task-timeout', A, D],
  ['GET', '/api/settings/task-stall-minutes', A, D],
  ['GET', '/api/settings/idle-worker-stop', A, D],
  ['GET', '/api/settings/worker-stop-grace', A, D],
  ['GET', '/api/settings/preview-max-live', A, D],
  ['GET', '/api/settings/restart-resume', A, D],
  ['GET', '/api/settings/project-placement', A, D],
  ['GET', '/api/settings/pwa-app-name', A, D],
  ['GET', '/api/settings/windows-autostart', A, D],
  ['GET', '/api/settings/cursor-allowance', A, D],
  ['GET', '/api/settings/cursor-dashboard-token', A, D],
  ['GET', '/api/settings/grok-allowance', A, D],
  ['GET', '/api/settings/relay-restart-max-wait', A, D],
  ['GET', '/api/settings/shares', A, D],
  ['GET', '/api/claude/auth/status', A, D],
  ['GET', '/api/grok/auth/status', A, D],
  ['GET', '/api/gemini-plan/auth/status', A, D],
  ['GET', '/api/openai-image-presets', A, A],

  // ── Prompt and session life (owner_approved ignored, plan-only and
  // mayCreateSessions held, as for a remote caller: decided in the routes).
  // The R rows that change a session: an agent token's own request only for
  // its own session or one it started (server/services/agent-session-reach.mjs).
  ['POST', '/api/message', R, A],
  ['POST', '/api/conversation/bootstrap', R, A],
  ['POST', '/api/conversation/:conversationId/cancel-turn', R, A],
  ['POST', '/api/conversation/:conversationId/cancel-queued-turn', R, D],
  ['POST', '/api/conversation/:conversationId/subagent/:subagentRunId/cancel', R, D],
  ['POST', '/api/conversation/:conversationId/background-task/:taskId/stop', R, D],
  ['POST', '/api/conversation/:id/archive', R, A],
  ['POST', '/api/conversation/:id/unarchive', R, D],
  ['POST', '/api/conversation/:id/compact', R, D],
  ['POST', '/api/conversation/:id/relaunch-with-workspace-root', R, D],
  ['POST', '/api/conversation/:id/workspace-root', R, D],
  ['POST', '/api/conversation/:id/refresh-history', A, D],
  ['POST', '/api/conversation/:id/billing', R, D],
  ['PATCH', '/api/conversation/:id', R, D],
  ['PATCH', '/api/conversation/:id/settings', R, R],
  ['PATCH', '/api/conversation/:id/preferences', R, D],
  ['PATCH', '/api/conversation/:id/draft', R, D],
  ['PATCH', '/api/conversation/:id/message/:messageId/pin', R, D],

  // ── Worker plumbing
  ['POST', '/api/response', A, D],
  ['POST', '/api/stream', A, D],
  ['POST', '/api/thought', A, D],
  ['POST', '/api/activity', R, D],
  ['POST', '/api/heartbeat', A, D],
  ['POST', '/api/turn-started', A, D],
  ['GET', '/api/pending', A, D],
  ['GET', '/api/control/active', A, D],
  ['POST', '/api/control/:controlId/result', A, D],
  ['POST', '/api/continuation-turn', A, D],
  ['POST', '/api/queue-consumed', A, D],
  ['POST', '/api/queue-cancelled', A, D],
  ['POST', '/api/requeue', A, D],
  ['POST', '/api/background-task-settled', A, D],
  ['POST', '/api/background-tasks', A, D],
  ['POST', '/api/background-tasks/:taskId/output-snapshot', A, D],
  ['POST', '/api/subagent-run', A, D],
  ['POST', '/api/subagent-timeline', A, D],
  ['POST', '/api/grok-native-session', A, D],
  ['POST', '/api/claude-native-session', A, D],
  ['POST', '/api/cursor-agent-id', A, D],
  ['POST', '/api/claude-context-usage', A, D],
  ['POST', '/api/cursor-context-usage', A, D],
  ['POST', '/api/grok-context-usage', A, D],
  // The gemini-plan worker's reports (gemini-plan-worker-routes.mjs).
  ['POST', '/api/gemini-plan-native-session', A, D],
  ['POST', '/api/gemini-plan-context-usage', A, D],
  ['POST', '/api/gemini-plan-models', A, D],
  ['POST', '/api/gemini-plan-session-info', A, D],
  ['POST', '/api/gemini-plan-signed-out', A, D],
  // The openai-codex worker's reports (openai-codex-worker-routes.mjs).
  ['POST', '/api/openai-codex-native-session', A, D],
  ['POST', '/api/openai-codex-context-usage', A, D],
  // A Codex worker's account/rateLimits/updated (the Codex plan's usage card).
  ['POST', '/api/codex-plan-rate-limits', A, D],
  // A codex-plan chat's Codex refused as signed out: the relay checks the sign-in.
  ['POST', '/api/codex-plan-signed-out', A, D],
  ['POST', '/api/turn-token-usage', A, D],
  // The spend cap check of the Codex and bridge workers (read-only).
  ['GET', '/api/turn-token-usage/spend-cap', A, D],
  ['POST', '/api/claude-plan-usage', A, D],
  ['POST', '/api/claude-usage-limit', A, D],
  ['POST', '/api/claude-api-usage', A, D],
  ['POST', '/api/copilot-plan-usage', A, D],
  ['POST', '/api/cursor-plan-usage', A, D],
  ['POST', '/api/grok-plan-usage', A, D],
  ['POST', '/api/deepseek-plan-usage', A, D],
  ['POST', '/api/models/snapshot', A, D],
  ['POST', '/api/claude-cloud-session', A, D],
  ['GET', '/api/claude-cloud-session', A, D],
  ['POST', '/api/claude-cloud/login-nudge', A, D],
  ['POST', '/api/image-operations/:operationId/execute', A, D],
  ['POST', '/api/openai/images/generate', A, D],
  ['POST', '/api/images/generate', A, D],

  // ── Own cards; answering is the person's alone (every row, §0.1)
  ['GET', '/api/relay-questions', A, A],
  ['GET', '/api/relay-question/:id', A, A],
  ['POST', '/api/relay-question', A, D],
  ['POST', '/api/relay-question/:id/timeout', R, D],
  ['POST', '/api/relay-question/:id/answer', D, D],
  ['POST', '/api/relay-question/:id/dismiss', D, D],
  ['GET', '/api/relay-boards', A, D],
  ['GET', '/api/relay-board/:id', A, D],
  ['POST', '/api/relay-board', A, D],
  ['POST', '/api/relay-board/:id/action', D, D],

  // ── relay_tool, relay events and schedules
  ['POST', '/api/remote-relays/tool', A, D],
  ['GET', '/api/remote-relays/summary', A, D],
  ['GET', '/api/remote-relays/inflight', A, D],
  ['GET', '/api/relay-events/subscriptions', A, D],
  ['DELETE', '/api/relay-events/subscriptions/:id', A, D],
  ['GET', '/api/relay-schedules', A, D],
  ['DELETE', '/api/relay-schedules/:id', A, D],

  // ── Inbox: the person's
  ['GET', '/api/inbox', D, D],
  ['GET', '/api/relay-asks', D, D],
  ['POST', '/api/inbox/relays/:relayId/asks/:id/answer', D, D],
  ['POST', '/api/inbox/relays/:relayId/asks/:id/dismiss', D, D],
  ['POST', '/api/inbox/held-answers/:id/withdraw', D, D],
  ['POST', '/api/inbox/held-answers/:id/told', D, D],
  ['POST', '/api/projects/:projectId/verifications/:verificationId/answer', D, D],
  ['POST', '/api/projects/:projectId/rule-proposals/:proposalId/answer', D, D],
  ['POST', '/api/projects/:projectId/repo-proposals/:proposalId/answer', D, D],
  ['POST', '/api/projects/:projectId/backfills/:backfillId/answer', D, D],

  // ── Paired relays' own routes (with peer keys: peer only)
  ['POST', '/api/relay-asks/remote/ask', D, A],
  ['POST', '/api/relay-asks/remote/status', D, A],
  ['POST', '/api/relay-asks/remote/withdraw', D, A],
  ['GET', '/api/relay-asks/remote/inbox', D, A],
  ['POST', '/api/relay-events/remote/subscribe', D, A],
  ['POST', '/api/relay-events/remote/pull', D, A],
  // The person's answer from a paired relay's Inbox: the route checks the
  // pairing's permission for the card's kind (relay-ask-routes.mjs).
  ['POST', '/api/relay-asks/remote/answer', D, A],
  ['POST', '/api/relay-asks/remote/dismiss', D, A],
  // Peer keys: delivery, check, request. The owner may call them too (a
  // holder without a key asks on the token it holds).
  ['POST', '/api/remote-relays/peer-key', D, A],
  ['GET', '/api/remote-relays/peer-key/check', D, A],
  ['POST', '/api/remote-relays/peer-key/request', D, A],
  // The project tracker of this relay, for the agents of a paired relay (the
  // route refuses anything but a current pairing's key).
  ['POST', '/api/remote-projects/list', D, A],
  ['POST', '/api/remote-projects/read', D, A],
  ['POST', '/api/remote-projects/next-slice', D, A],
  ['POST', '/api/remote-projects/update-project', D, A],
  ['POST', '/api/remote-projects/update-slice', D, A],
  ['POST', '/api/remote-projects/propose-rule', D, A],
  ['POST', '/api/remote-projects/commit-check-result', D, A],
  ['POST', '/api/remote-projects/check-commit', D, A],
  ['POST', '/api/remote-projects/release-claims', D, A],
  ['POST', '/api/remote-projects/import', D, A],
  ['POST', '/api/remote-projects/move-status', D, A],
  ['POST', '/api/remote-projects/move-check', D, A],
  ['POST', '/api/remote-projects/activity', D, A],
  ['POST', '/api/remote-projects/session-lineage', D, A],
  ['POST', '/api/remote-projects/reopened', D, A],
  ['POST', '/api/remote-projects/group-link', D, A],
  // The owner's project page from a paired relay (project-owner-peer.mjs):
  // the person there, behind that relay's key.
  ['POST', '/api/remote-projects/owner-page', D, A],
  ['POST', '/api/remote-projects/owner-write', D, A],
  // The browsers linked to this relay, for the agents of a paired relay the
  // owner lets use them (the route refuses anything but a current pairing's key).
  ['POST', '/api/remote-browser/call', D, A],
  // The pipelines of this relay, for the agents of a paired relay (the
  // route refuses anything but a current pairing's key).
  ['POST', '/api/remote-pipelines/call', D, A],
  // A paired relay's pipeline script step (pipeline-scripts.mjs; the same key check).
  ['POST', '/api/remote-pipeline-script/call', D, A],
  // A pipeline run's file, for the relay that runs a step needing it (
  // a current pairing's key with full permission only).
  ['POST', '/api/remote-pipelines/file-stat', D, A],
  ['GET', '/api/remote-pipelines/file-content', D, A],
  // The Projects view and attaching a session group: the person's.
  ['GET', '/api/projects', D, D],
  ['POST', '/api/projects/:projectId/groups', D, D],
  ['DELETE', '/api/projects/:projectId/groups/:groupId', D, D],
  ['GET', '/api/projects/:projectId', D, D],
  ['GET', '/api/projects/:projectId/history', D, D],
  // A paired relay's project page opened here: the person's alone.
  ['GET', '/api/projects/remote/:relayId/:projectId', D, D],
  ['POST', '/api/projects/remote/:relayId/:projectId/write', D, D],
  ['POST', '/api/projects/:projectId/slices/:sliceId/check-again', D, D],
  ['POST', '/api/projects/:projectId/slices/:sliceId/reopen', D, D],
  ['POST', '/api/projects/:projectId/slices/:sliceId/verify', D, D],
  ['POST', '/api/projects/:projectId/slices/:sliceId/warnings/dismiss', D, D],
  ['POST', '/api/projects/:projectId/slices/:sliceId/warnings/undismiss', D, D],
  ['POST', '/api/projects/:projectId/slices/:sliceId/move', D, D],
  ['POST', '/api/projects/:projectId/milestones/:milestoneId/slices/order', D, D],
  ['POST', '/api/projects/:projectId/milestones/order', D, D],
  ['POST', '/api/projects/:projectId/milestones', D, D],
  ['POST', '/api/projects/:projectId/releases', D, D],
  ['PATCH', '/api/projects/:projectId/releases/:releaseId', D, D],
  ['POST', '/api/projects/:projectId/releases/:releaseId/members', D, D],
  ['POST', '/api/projects/:projectId/releases/:releaseId/close', D, D],
  ['POST', '/api/projects/:projectId/releases/:releaseId/reopen', D, D],
  ['PATCH', '/api/projects/:projectId/releases/:releaseId/notes', D, D],
  ['DELETE', '/api/projects/:projectId/releases/:releaseId', D, D],
  ['PATCH', '/api/projects/:projectId/milestones/:milestoneId', D, D],
  ['POST', '/api/projects/:projectId/milestones/:milestoneId/close', D, D],
  ['POST', '/api/projects/:projectId/milestones/:milestoneId/reopen', D, D],
  ['POST', '/api/projects/:projectId/milestones/:milestoneId/park', D, D],
  ['POST', '/api/projects/:projectId/milestones/:milestoneId/unpark', D, D],
  ['POST', '/api/projects/:projectId/slices', D, D],
  ['PATCH', '/api/projects/:projectId/slices/:sliceId', D, D],
  ['DELETE', '/api/projects/:projectId/links/:linkId', D, D],
  ['PATCH', '/api/projects/:projectId', D, D],
  ['GET', '/api/projects/:projectId/move-targets', D, D],
  ['POST', '/api/projects/:projectId/move', D, D],
  ['POST', '/api/projects/:projectId/move/resolve', D, D],
  ['POST', '/api/projects/:projectId/import/answer', D, D],
  ['POST', '/api/inbox/project-moves/:moveId/answer', D, D],
  ['POST', '/api/inbox/project-same-name/dismiss', D, D],
  // The Pipelines view: the person's editor (agents get their own actions).
  ['GET', '/api/pipelines', D, D],
  ['POST', '/api/pipelines', D, D],
  ['GET', '/api/pipelines/schema', D, D],
  ['POST', '/api/pipelines/check', D, D],
  ['GET', '/api/pipelines/:pipelineId', D, D],
  ['PATCH', '/api/pipelines/:pipelineId', D, D],
  ['DELETE', '/api/pipelines/:pipelineId', D, D],
  ['GET', '/api/pipelines/:pipelineId/revisions', D, D],
  ['GET', '/api/pipelines/:pipelineId/revisions/:rev', D, D],
  ['POST', '/api/pipelines/:pipelineId/revert', D, D],
  ['GET', '/api/pipelines/:pipelineId/mirror', D, D],
  ['POST', '/api/pipelines/:pipelineId/mirror/import', D, D],
  ['POST', '/api/pipelines/:pipelineId/mirror/overwrite', D, D],
  // Its switches (controls:): an agent sets them with relay_tool control_run {pipeline, controls}.
  ['POST', '/api/pipelines/:pipelineId/controls', D, D],
  // The owner's "Agents may run and control": never an agent's or a paired relay's.
  ['POST', '/api/pipelines/:pipelineId/agents-may-run', D, D],
  ['POST', '/api/pipelines/:pipelineId/agent-edits-keep', D, D],
  // The owner's pause switch (no revision): agents pause through a text edit their grant covers.
  ['POST', '/api/pipelines/:pipelineId/pause', D, D],
  // The pipeline organizer: the owner's pins, tags, groups, Quick switches, sort and answers to agents' changes, never an agent's or a paired relay's.
  ['POST', '/api/pipeline-organizer/pipelines/:pipelineId', D, D],
  ['POST', '/api/pipeline-organizer/order', D, D],
  ['POST', '/api/pipeline-organizer/quick', D, D],
  ['GET', '/api/pipeline-organizer/settings', D, D],
  ['POST', '/api/pipeline-organizer/settings', D, D],
  ['POST', '/api/pipeline-organizer/agent-changes/:changeId', D, D],
  ['POST', '/api/pipeline-organizer/groups', D, D],
  // Its own scripts and their revisions: the person's editor (agents get their own actions).
  ['GET', '/api/pipelines/:pipelineId/scripts', D, D],
  ['POST', '/api/pipelines/:pipelineId/scripts', D, D],
  ['GET', '/api/pipelines/:pipelineId/scripts/:script', D, D],
  ['PATCH', '/api/pipelines/:pipelineId/scripts/:script', D, D],
  ['DELETE', '/api/pipelines/:pipelineId/scripts/:script', D, D],
  ['POST', '/api/pipelines/:pipelineId/scripts/:script/rename', D, D],
  ['POST', '/api/pipelines/:pipelineId/scripts/:script/restore', D, D],
  ['POST', '/api/pipelines/:pipelineId/scripts/:script/revert', D, D],
  ['GET', '/api/pipelines/:pipelineId/scripts/:script/revisions', D, D],
  ['GET', '/api/pipelines/:pipelineId/scripts/:script/revisions/:rev', D, D],
  // What each program of a script segment finds on this relay (the segment panel).
  ['GET', '/api/pipelines/script-programs', D, D],
  // Its triggers: the Run button, the manual Start, the hooks and their
  // secrets (shown once). An agent runs a pipeline with relay_tool run_pipeline.
  ['POST', '/api/pipelines/:pipelineId/runs', D, D],
  ['POST', '/api/pipelines/:pipelineId/runs/:runId/start', D, D],
  ['GET', '/api/pipelines/:pipelineId/triggers', D, D],
  ['POST', '/api/pipelines/:pipelineId/hooks', D, D],
  ['POST', '/api/pipelines/:pipelineId/hooks/:hookId/rotate', D, D],
  ['DELETE', '/api/pipelines/:pipelineId/hooks/:hookId', D, D],
  // A run's registered file, for the person; a step reads it through its run.
  ['GET', '/api/pipelines/runs/:runId/files/:fileId', D, D],
  ['GET', '/api/pipelines/:pipelineId/runs', D, D],
  ['GET', '/api/pipelines/:pipelineId/runs/:runId', D, D],
  ['GET', '/api/pipelines/:pipelineId/runs/:runId/steps/:stepId/log', D, D],
  // The person's answer to a held run, as its card's (an agent uses control_run).
  ['POST', '/api/pipelines/:pipelineId/runs/:runId/holds/:holdId/answer', D, D],
  ['POST', '/api/pipelines/:pipelineId/runs/:runId/control', D, D],
  // Settings → Secrets: the person's; no route answers a value.
  ['GET', '/api/settings/secrets', D, D],
  ['PUT', '/api/settings/secrets/:name', D, D],
  ['DELETE', '/api/settings/secrets/:name', D, D],
  // Settings → Pipeline folder: the person's alone; agents and paired relays cannot set or clear it.
  ['GET', '/api/settings/pipeline-root', D, D],
  ['PUT', '/api/settings/pipeline-root', D, D],

  // ── Drives, files, repo, git, uploads: the person's. An agent uses its
  // own tools for files (AGENT_FILE_ROUTE_KEYS: their own refusal text).
  ['POST', '/api/upload', D, D],
  ['GET', '/api/files/{*splat}', D, D],
  ['GET', '/api/files-preview/{*splat}', D, D],
  ['GET', '/api/repo/tree', D, D],
  ['GET', '/api/repo/list', D, D],
  ['POST', '/api/repo/mkdir', D, D],
  ['POST', '/api/repo/rename', D, D],
  ['POST', '/api/repo/delete', D, D],
  ['POST', '/api/repo/upload', D, D],
  ['GET', '/api/drives/roots', D, D],
  ['GET', '/api/drives/list', D, D],
  ['GET', '/api/drives/file', D, D],
  ['GET', '/api/drives/files-preview', D, D],
  ['POST', '/api/drives/mkdir', D, D],
  ['POST', '/api/drives/rename', D, D],
  ['POST', '/api/drives/delete', D, D],
  ['POST', '/api/drives/upload', D, D],
  ['GET', '/api/session-root/list', D, D],
  ['GET', '/api/git/remote', D, D],
  ['GET', '/api/git/status', D, D],
  ['GET', '/api/git/diff', D, D],
  ['POST', '/api/git/pull', D, D],

  // ── Previews: the agent's own conversation only (decided in the routes)
  ['GET', '/api/previews', R, D],
  ['POST', '/api/previews', R, D],
  ['DELETE', '/api/previews/:token', R, D],

  // ── Conversation groups: reads; moving a session (an agent token: its own
  // or one it started) into an existing group or out of one. Creating,
  // renaming, deleting, stopping and archiving groups are the person's.
  ['GET', '/api/conversation-groups', A, A],
  ['PUT', '/api/conversation/:id/group', R, D],
  ['DELETE', '/api/conversation/:id/group', R, D],

  // ── Restart: the queued restart only, and its cancel (§3.5)
  ['POST', '/api/relay/shutdown', R, D],
  ['POST', '/api/relay/shutdown/cancel', A, D],
  // The storage hold's "Check now and resume": the person, or the oar command's token (the route decides).
  ['POST', '/api/relay/storage-hold/check', R, D],
  // The maintenance hold: its release is the person's or the oar command's; the reboot takes the hold_id of a
  // live hold, from an agent only for the run its session is a step of (the routes decide). Never a paired relay.
  ['POST', '/api/relay/maintenance-hold/release', R, D],
  ['POST', '/api/relay/maintenance-hold/reboot', R, D],

  // ── `oar url --sign-in`: the cli token straight over loopback only (the
  // route refuses every other principal, the person included; §13.2, 2c)
  ['POST', '/api/auth/signin-codes/terminal', R, D],
  // `oar relays`: the same, the paired relays without any token
  ['GET', '/api/remote-relays/local-list', R, D],
  // `oar url --pair`: the same, this relay's address with a pairing code
  ['POST', '/api/remote-relays/pair-codes/terminal', R, D],
];

// The cookie-only surface: GETs of content a browser loads by itself
// (<img>, <video>, a download in a new tab), which cannot carry the
// session's proof key header. Every other request with the session cookie
// needs the key (403 AUTH_SESSION_PROOF without it), GETs included. Each
// route here serves bytes the relay itself chose and names by id or hash
// (an upload, a generated image, an indexed media item): a page on another
// port of the host that replays the cookie can fetch those, and nothing
// else: no transcript, setting, card or secret, no file by path, no write.
// The media route is tag-gated besides: its ids count up, so it answers 404
// to any id without its tag `t` (server/services/media-tag.mjs).
// docs/security.md lists them; relay-route-policy-walk.test.mjs walks them.
export const COOKIE_ONLY_API_ROUTES = Object.freeze([
  'GET /api/upload/:sha256/content',
  'GET /api/generated-image/:conversationId/:messageId/:imageId/content',
  'GET /api/generated-image/:conversationId/:messageId/partials/:fileName',
  'GET /api/media/:id/content',
]);
const COOKIE_ONLY_KEYS = new Set(COOKIE_ONLY_API_ROUTES);

// The routes that read any file by its path. They are not cookie-only: a
// cookie request needs the proof key, or a file capability in the query
// (`k`, FILE_CAPABILITY_PARAM) that the page asked for with its key at
// POST /api/files/capability. A capability is an HMAC under a key only the
// relay holds, over the browser session's id, the exact path the route
// resolves and an expiry at most 10 minutes out (server/services/
// file-capability.mjs); it opens that one file for that session while the
// session lives, Range requests included, and only together with the
// session's own cookie. Whatever the credential, these routes never serve
// the relay's secrets file, its database files or its config.
export const FILE_CAPABILITY_API_ROUTES = Object.freeze([
  'GET /api/files/{*splat}',
  'GET /api/drives/file',
]);
const FILE_CAPABILITY_KEYS = new Set(FILE_CAPABILITY_API_ROUTES);
export const FILE_CAPABILITY_PARAM = 'k';
export const FILE_CAPABILITY_TTL_MS = 10 * 60_000;

// Registered without `auth`: public by design (shared links, their media).
// Listed so the router walk can tell them from a forgotten `auth`.
export const PUBLIC_API_ROUTES = Object.freeze([
  'GET /api/shared/:token',
  'GET /api/shared/:token/subagent/:subagentRunId',
  'POST /api/shared/:token/presence',
  'GET /api/shared/:token/upload/:sha256/content',
  'GET /api/shared/:token/generated-image/:messageId/:imageId/content',
]);

// Registered without `auth` because they check the credential themselves:
// the sign-in exchange takes the owner token or a sign-in code (`oarc1_`),
// which `auth` never accepts, and refuses agents and paired relays.
export const SIGN_IN_API_ROUTES = Object.freeze([
  'POST /api/auth/session',
]);

// Registered without `auth` because the pairing code in the body is the
// credential: the browser extension trades it for its key, strictly over
// loopback and from its own Origin (server/routes/browser-link-routes.mjs).
export const BROWSER_LINK_API_ROUTES = Object.freeze([
  'POST /api/browser-link/pair',
]);

// Registered without `auth` because Telegram cannot send the relay's
// credentials: a bot in webhook mode gets its updates here. Fenced by the
// secret the relay gave setWebhook (X-Telegram-Bot-Api-Secret-Token), checked
// in constant time against that bot's stored SHA-256; only a bot in webhook
// mode has one. Every refusal is the same empty 401, none is logged, and the
// route only hands the update to the bot's own handling (the linked chat or
// a start code), never to anything else (server/routes/telegram-webhook-routes.mjs).
export const TELEGRAM_WEBHOOK_API_ROUTES = Object.freeze([
  'POST /api/telegram/:botId/webhook',
]);

// Registered without `auth` because a webhook caller cannot send the relay's
// credentials: a pipeline's hook starts a run here. Fenced by the
// hook's own secret (X-OAR-Hook-Secret), checked in constant time against its
// stored SHA-256; every refusal is the same empty 401, the body is capped at
// 256 KB while it streams, 30 calls a minute per hook. It only hands the body,
// mapped onto the input ports, to engine.trigger for that hook's pipeline
// (server/routes/pipeline-trigger-routes.mjs). The run's 202 answer carries a
// run token (X-OAR-Run-Token): with it the caller reads that run and settles
// its gates open to hooks, the same 401 for every refusal, compared in
// constant time against the token's stored SHA-256 (pipeline-hook-runs.mjs).
export const PIPELINE_HOOK_API_ROUTES = Object.freeze([
  'POST /api/pipelines/hooks/:hookId',
  'GET /api/pipelines/hooks/:hookId/runs/:runId',
  'POST /api/pipelines/hooks/:hookId/runs/:runId/settle',
]);

// The relay's own in-process calls (the `internal` principal: the pipeline
// executors through the loopback, server/services/pipeline-executors.mjs):
// what create_session reads and makes, the window read-back, the archive, and
// an image step's turn (relay_tool send: the session read, then the message),
// and the stop of a step's turn when its run is cancelled or stopped or
// cancel_step ends it (relay_tool stop; INTERNAL_STEP_ROUTES below). Every
// other route refuses it (403);
// relay-auth-principals.test.mjs walks the whole table.
export const INTERNAL_API_ROUTES = Object.freeze([
  'GET /api/status',
  'GET /api/models',
  'GET /api/image-usage',
  'GET /api/conversation/:id',
  'POST /api/message',
  'GET /api/settings/copilot',
  'GET /api/settings/claude',
  'GET /api/settings/cursor',
  'GET /api/settings/grok',
  'GET /api/settings/openai',
  'GET /api/settings/claude-cloud',
  'GET /api/settings/deepseek',
  'GET /api/settings/claude-api',
  ...MODEL_BRIDGE_PROVIDER_TYPES.map((kind) => `GET /api/settings/${kind}`),
  'GET /api/settings/gemini-plan',
  'GET /api/settings/openai-codex',
  'GET /api/settings/codex-plan',
  'GET /api/settings/qwen',
  'POST /api/conversation/bootstrap',
  'GET /api/context/:conversationId',
  'POST /api/conversation/:id/archive',
  'POST /api/conversation/:conversationId/cancel-turn',
  'POST /api/conversation/:conversationId/cancel-queued-turn',
]);
const INTERNAL_KEYS = new Set(INTERNAL_API_ROUTES);

// Of those, the routes of a pipeline step's own session (an image step's turn,
// the stop of a step's own turn, the withdraw of its queued prompt): the internal caller
// passes only with the step scope in its in-process tag (origin 'pipelines'
// and the step's own session), and only toward that
// session: the route's `:id` or `:conversationId`, the message's
// `conversationId`. Any other internal call is refused (403) there.
export const INTERNAL_STEP_ROUTES = Object.freeze([
  'GET /api/conversation/:id',
  'POST /api/message',
  'POST /api/conversation/:conversationId/cancel-turn',
  'POST /api/conversation/:conversationId/cancel-queued-turn',
]);
const INTERNAL_STEP_TARGETS = Object.freeze({
  'GET /api/conversation/:id': (req) => req?.params?.id,
  'POST /api/message': (req) => req?.body?.conversationId,
  'POST /api/conversation/:conversationId/cancel-turn': (req) => req?.params?.conversationId,
  'POST /api/conversation/:conversationId/cancel-queued-turn': (req) => req?.params?.conversationId,
});

/**
 * May this internal principal use this route? The INTERNAL_API_ROUTES only;
 * an INTERNAL_STEP_ROUTES one only with the step scope and toward its session.
 */
export function internalCallAllowed(req, principal) {
  const routePath = req?.route?.path;
  if (!isInternalRoute(req?.method, routePath)) return false;
  const target = INTERNAL_STEP_TARGETS[routeKey(req?.method, routePath)];
  if (!target) return true;
  const own = typeof principal?.conversationId === 'string' ? principal.conversationId.trim() : '';
  const asked = target(req);
  return principal?.origin === 'pipelines' && !!own && typeof asked === 'string' && asked.trim() === own;
}

// Person-only routes that are written down on purpose (so the table and the
// router walk stay in step); everything not in TABLE is person-only anyway.
export const PERSON_ONLY_ROUTES = Object.freeze([
  // Browser sessions, sign-in codes, the owner token, the security notices
  'DELETE /api/auth/session',
  'GET /api/auth/sessions',
  'PATCH /api/auth/sessions/:id',
  'DELETE /api/auth/sessions/:id',
  'DELETE /api/auth/sessions',
  'POST /api/auth/signin-codes',
  'GET /api/auth/owner-token',
  'POST /api/auth/owner-token/rotate',
  'GET /api/auth/notices',
  'POST /api/auth/notices/:id/dismiss',
  'POST /api/auth/notices/dismiss-signins',
  // File capabilities (`k`) for the page's own native loads: a browser
  // session with its proof key (the owner token gets the links back as they
  // are). An agent reads files with its own token and needs none.
  'POST /api/files/capability',
  // Session delete cannot be undone (§12).
  'DELETE /api/conversation/:id',
  // Shares
  'POST /api/conversation/:id/share',
  'POST /api/conversation/:id/share/renew',
  'DELETE /api/conversation/:id/share',
  'GET /api/shares',
  'GET /api/conversation/:id/share/opens',
  'GET /api/conversation/:id/share-preview',
  'GET /api/conversation/:id/share-preview/subagent/:subagentRunId',
  'PATCH /api/conversation/:id/message/:messageId/share-visibility',
  'POST /api/conversation/:id/share-visibility/unhide-all',
  'POST /api/settings/shares',
  'GET /api/settings/shares/stored-viewer-ips',
  'DELETE /api/settings/shares/stored-viewer-ips',
  // Settings writes and provider logins
  'POST /api/settings/default-session-workspace-root',
  'POST /api/settings/openai',
  'POST /api/settings/copilot',
  'PUT /api/openai-image-presets',
  'DELETE /api/openai-image-presets/:name',
  'POST /api/settings/claude',
  'POST /api/claude/auth/login/start',
  'POST /api/claude/auth/login/code',
  'POST /api/claude/auth/login/cancel',
  'POST /api/claude/auth/logout',
  'POST /api/grok/auth/login/start',
  'POST /api/grok/auth/login/cancel',
  'POST /api/grok/auth/logout',
  'POST /api/settings/grok',
  'POST /api/settings/cursor',
  'POST /api/settings/deepseek',
  'POST /api/settings/claude-api',
  // The bridge providers': the key check calls the vendor with the stored
  // key, the person's, like the write.
  ...MODEL_BRIDGE_PROVIDER_TYPES.flatMap((kind) => [`POST /api/settings/${kind}`, `POST /api/settings/${kind}/test`]),
  'POST /api/settings/claude-cloud',
  // Gemini (Google AI plan): the settings, a status check that runs agy, and
  // the sign-in, whose code route carries the pasted code.
  'POST /api/settings/gemini-plan',
  'POST /api/settings/gemini-plan/status',
  'POST /api/settings/openai-codex',
  'POST /api/settings/codex-plan',
  // Qwen Image: the settings, and Test key, which sends the stored key.
  'POST /api/settings/qwen',
  'POST /api/settings/qwen/test',
  'POST /api/gemini-plan/auth/login/start',
  'POST /api/gemini-plan/auth/login/code',
  'POST /api/gemini-plan/auth/login/cancel',
  'POST /api/gemini-plan/auth/logout',
  // "Check quota now": one agy usage call (it sends Google telemetry), the person's click only.
  'POST /api/gemini-plan/usage/check',
  // Codex on the ChatGPT plan: the sign-in, all of it (the status carries the
  // user code and link while a sign-in waits).
  'GET /api/codex-plan/auth/status',
  'POST /api/codex-plan/auth/login/start',
  'POST /api/codex-plan/auth/login/cancel',
  'POST /api/codex-plan/auth/logout',
  // The Codex card's "Check now": one limits read through the account host, the person's click.
  'POST /api/codex-plan/usage/check',
  // The tool selection's defaults and "Set all sessions to default"
  'GET /api/settings/tools',
  'POST /api/settings/tools',
  'POST /api/settings/tools/apply-to-sessions',
  'POST /api/settings/turn-ceiling',
  'POST /api/settings/subagent-record-retention',
  'POST /api/settings/share-path-privacy',
  'POST /api/settings/background-task-timeout',
  'POST /api/settings/task-stall-minutes',
  'POST /api/settings/idle-worker-stop',
  'POST /api/settings/worker-stop-grace',
  'POST /api/settings/preview-max-live',
  'POST /api/settings/restart-resume',
  'GET /api/settings/cli-direct-send',
  'POST /api/settings/cli-direct-send',
  'POST /api/settings/project-placement',
  'POST /api/settings/pwa-app-name',
  // The locale of the person's device in use (app/i18n.mjs).
  'POST /api/settings/ui-locale',
  'POST /api/settings/windows-autostart',
  'POST /api/settings/cursor-allowance',
  'POST /api/settings/cursor-dashboard-token',
  'POST /api/settings/grok-allowance',
  'POST /api/settings/relay-restart-max-wait',
  // Settings → MCP servers (mcp-server-routes.mjs): a server names relay secrets, never a value.
  // The MCP gateway itself listens on its own loopback port, not on the relay's.
  'GET /api/settings/mcp-servers',
  'POST /api/settings/mcp-servers',
  'PATCH /api/settings/mcp-servers/:name',
  'DELETE /api/settings/mcp-servers/:name',
  'POST /api/settings/mcp-servers/:name/test',
  'POST /api/settings/mcp-servers/:name/accept-tools',
  'POST /api/settings/mcp-servers/:name/package/install',
  'POST /api/settings/mcp-servers/:name/package/confirm',
  'POST /api/settings/mcp-servers/:name/package/check-note',
  'GET /api/settings/mcp-servers/:name/logs',
  'POST /api/settings/mcp-servers/:name/owner',
  // The owner's switches for agents (mcp-agent-access.mjs) and the Inbox notices of their changes.
  'PUT /api/settings/mcp-servers/agent-access',
  'POST /api/inbox/mcp-agent-changes/dismiss',
  'POST /api/model-refresh-settings',
  'PATCH /api/model-variants',
  'POST /api/model-variants/refresh',
  'POST /api/model-variants/seen',
  'POST /api/workspace-root',
  'POST /api/workspace-root/attribution',
  'POST /api/deepseek-usage-import',
  // Pairings
  'GET /api/remote-relays',
  'POST /api/remote-relays',
  'POST /api/remote-relays/pair',
  'PATCH /api/remote-relays/:id',
  'DELETE /api/remote-relays/:id',
  'POST /api/remote-relays/:id/check',
  // Peer keys: Re-pair, Renew, Revoke, confirm a changed identity, dismiss
  // the refusal notice
  'POST /api/remote-relays/:id/repair',
  'POST /api/remote-relays/:id/renew-key',
  'POST /api/remote-relays/:id/revoke-key',
  'POST /api/remote-relays/:id/confirm-identity',
  'POST /api/remote-relays/:id/refusal-notice/dismiss',
  // One-way pairing: the relay that adds this one asks, with the owner
  // token from the pairing link, for a key of its own (inbound only).
  // Never an agent token or a paired relay's key.
  'POST /api/remote-relays/peer-key/inbound',
  'GET /api/settings/remote-relays',
  'POST /api/settings/remote-relays',
  'GET /api/settings/agent-sessions',
  'POST /api/settings/agent-sessions',
  // Browser link: the linked browsers, pairing codes, revoke, and whether
  // agents may use them
  'GET /api/browser-link',
  'POST /api/browser-link/codes',
  'DELETE /api/browser-link/:id',
  'POST /api/settings/browser-link',
  // Chat bots: their tokens, the start codes, the linked chat and the linked sessions
  'GET /api/bots',
  'POST /api/bots',
  'DELETE /api/bots/:id',
  'POST /api/bots/:id/link-code',
  'POST /api/bots/:id/unlink-chat',
  'PATCH /api/bots/:id',
  'POST /api/bots/:id/token',
  'POST /api/bots/:id/restart-poll',
  // A bot's inbound mode: polling, or a webhook set with Telegram
  'POST /api/bots/:id/mode',
  'POST /api/bots/:id/sessions/:conversationId',
  'DELETE /api/bots/:id/sessions/:conversationId',
  'POST /api/bots/:id/sessions/:conversationId/default',
  'POST /api/bots/:id/sessions/:conversationId/mode',
  // Push devices (a subscription would receive card contents)
  'GET /api/push/vapid-public-key',
  'GET /api/push/devices',
  'POST /api/push/subscribe',
  'PATCH /api/push/devices/:id',
  'DELETE /api/push/devices/:id',
  // Maintenance
  'POST /api/update/auto-check',
  'POST /api/update/check',
  'POST /api/update/dismiss',
  'POST /api/update/cancel',
  'POST /api/update/apply',
  'POST /api/cli/install',
  'POST /api/cli/install/cancel',
  'POST /api/agent-sdks/install',
  'POST /api/agent-sdks/install/cancel',
  'POST /api/host/suspend',
  'POST /api/host/suspend/cancel',
  'POST /api/usage-limit/resume',
  'POST /api/usage-limit/cancel',
  'POST /api/session-worker/:sdkSessionId/launch',
  'POST /api/session-worker/:sdkSessionId/kill',
  'POST /api/cache/rebuild',
  'POST /api/relay/pause',
  'POST /api/relay/resume',
  'POST /api/queue/empty',
  'POST /api/relay/shutdown/keep-waiting',
  // Groups: create, rename, delete, stop all, archive all
  'POST /api/conversation-groups',
  'PATCH /api/conversation-groups/:id',
  'DELETE /api/conversation-groups/:id',
  'POST /api/conversation-groups/:id/stop',
  'POST /api/conversation-groups/:id/archive',
]);

function routeKey(method, routePath) {
  const verb = String(method || '').toUpperCase() === 'HEAD' ? 'GET' : String(method || '').toUpperCase();
  return `${verb} ${String(routePath || '')}`;
}

const PERSON_ONLY = Object.freeze({ agent: D, peer: D, listed: false });

// The file routes above: an agent token's 403 there says to use its own tools.
const AGENT_FILE_ROUTE_KEYS = new Set([
  'POST /api/upload', 'GET /api/files/{*splat}', 'GET /api/files-preview/{*splat}',
  ...['tree', 'list'].map((verb) => `GET /api/repo/${verb}`),
  ...['mkdir', 'rename', 'delete', 'upload'].map((verb) => `POST /api/repo/${verb}`),
  ...['roots', 'list', 'file', 'files-preview'].map((verb) => `GET /api/drives/${verb}`),
  ...['mkdir', 'rename', 'delete', 'upload'].map((verb) => `POST /api/drives/${verb}`),
  'GET /api/session-root/list',
  ...['remote', 'status', 'diff'].map((verb) => `GET /api/git/${verb}`), 'POST /api/git/pull',
]);

/** Is this one of the person's file routes (drives, files, repo, git, uploads)? */
export function isAgentFileRoute(method, routePath) {
  if (typeof routePath !== 'string') return false;
  return AGENT_FILE_ROUTE_KEYS.has(routeKey(method, routePath));
}

export const RELAY_ROUTE_POLICY = (() => {
  const map = new Map();
  for (const [method, routePath, agent, peer] of TABLE) {
    const key = routeKey(method, routePath);
    if (map.has(key)) throw new Error(`relay-route-policy: ${key} is listed twice`);
    map.set(key, Object.freeze({ agent, peer, listed: true }));
  }
  for (const key of PERSON_ONLY_ROUTES) {
    if (map.has(key)) throw new Error(`relay-route-policy: ${key} is listed twice`);
    map.set(key, Object.freeze({ agent: D, peer: D, listed: true }));
  }
  for (const key of AGENT_FILE_ROUTE_KEYS) {
    if (map.get(key)?.agent !== D) throw new Error(`relay-route-policy: ${key} is a file route an agent may use`);
  }
  return map;
})();

/**
 * The policy of a route: `{ agent, peer, listed }`. An unknown route (or an
 * array of patterns, which only public pages use) is person-only.
 */
export function routePolicyFor(method, routePath) {
  if (typeof routePath !== 'string') return PERSON_ONLY;
  return RELAY_ROUTE_POLICY.get(routeKey(method, routePath)) || PERSON_ONLY;
}

export function relayRouteKey(method, routePath) {
  return routeKey(method, routePath);
}

/** May the relay's own in-process call (the `internal` principal) use this route? */
export function isInternalRoute(method, routePath) {
  if (typeof routePath !== 'string') return false;
  return INTERNAL_KEYS.has(routeKey(method, routePath));
}

/** May a request with the session cookie alone (no proof key) call this route? */
export function isCookieOnlyRoute(method, routePath) {
  if (typeof routePath !== 'string') return false;
  return COOKIE_ONLY_KEYS.has(routeKey(method, routePath));
}

/** Does this route take a file capability (`k`) in place of the proof key? */
export function isFileCapabilityRoute(method, routePath) {
  if (typeof routePath !== 'string') return false;
  return FILE_CAPABILITY_KEYS.has(routeKey(method, routePath));
}
