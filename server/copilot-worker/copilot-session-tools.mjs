/**
 * The session's tool selection as the Copilot worker applies it. The map
 * comes from the relay (shared/session-tools.mjs): OAR_SESSION_TOOLS at
 * launch and `sessionTools` on every delivery (read with the Claude worker's
 * helpers, which this worker shares).
 *
 * - OAR's `relay_tool` is left out of the session's tool definitions when it
 *   is off. Copilot has no preview tool: its agents publish previews through
 *   the localhost API, so `preview` off leaves the preview section out of the
 *   relay guidance (copilot-prompt-context.mjs) and the relay refuses the
 *   call (TOOL_DISABLED).
 * - The built-in names of the categories that are off go into
 *   `tools.excludedTools`, so the model is not offered them.
 * - onPermissionRequest refuses what slips through anyway (a custom
 *   sub-agent keeps the tools its own definition names): a shell request
 *   while shell is off, a write while edit is off, a read while read is off,
 *   a url while web is off, and a call of a tool whose name is off.
 * - The runtime takes all of this when the session opens: a delivery whose
 *   map differs from the one the open session was built with resumes the
 *   session with the new options before its turn
 *   (copilot-sdk-session-process.mjs, ensureSession).
 *
 * A null map applies nothing: every tool on, as before the selection.
 */

import { REMOTE_RELAY_TOOL_NAME, isRemoteRelayToolName } from '../../shared/remote-relay-tool-core.mjs';
import { BUILTIN_TOOL_PREFIX, builtinToolNamesOff } from '../../shared/session-tools.mjs';
import { sameSessionTools } from '../claude-worker/claude-session-tools.mjs';

export {
  resolveDeliveredSessionTools,
  sameSessionTools,
  sessionToolsFromEnv,
} from '../claude-worker/claude-session-tools.mjs';

// The permission request kinds a category answers for.
const PERMISSION_KIND_CATEGORY = Object.freeze({
  shell: 'shell',
  write: 'edit',
  read: 'read',
  url: 'web',
});

/**
 * What a map means for one Copilot session: whether `relay_tool` is defined,
 * the built-in names it is opened without, and every tool name the
 * permission guard refuses.
 */
export function copilotToolSelection(tools) {
  const relayTool = tools?.relay_tool !== false;
  const excludedTools = tools ? builtinToolNamesOff('github', tools) : [];
  const refusedNames = new Set([...excludedTools, ...(relayTool ? [] : [REMOTE_RELAY_TOOL_NAME])]);
  const refusedKinds = new Set(Object.entries(PERMISSION_KIND_CATEGORY)
    .filter(([, category]) => tools?.[`${BUILTIN_TOOL_PREFIX}${category}`] === false)
    .map(([kind]) => kind));
  return { relayTool, excludedTools, refusedNames, refusedKinds };
}

/** The tool a permission request is for, when it names one. */
function requestedToolName(request) {
  return String(request?.toolName || '').trim();
}

/**
 * onPermissionRequest with the selection's refusal in front of it. `getTools`
 * reads the map the open session was built with; nothing off passes the
 * request on unchanged.
 */
export function guardCopilotPermission(decide, getTools) {
  return async function onPermissionRequestWithSelection(request) {
    const { relayTool, refusedNames, refusedKinds } = copilotToolSelection(getTools?.() || null);
    const kind = String(request?.kind || '').trim().toLowerCase();
    const name = requestedToolName(request);
    // relay_tool off refuses it under every name it has had (remote_relay too).
    const nameOff = !!name && (refusedNames.has(name) || (!relayTool && isRemoteRelayToolName(name)));
    const what = refusedKinds.has(kind) ? `${kind} tools are` : (nameOff ? `${name} is` : '');
    if (what) {
      return {
        kind: 'reject',
        feedback: `${what} turned off for this session; only the owner can change that, in the session settings. Do not try another way.`,
      };
    }
    return decide(request);
  };
}

/**
 * The selection as one session runner keeps it. `getSessionTools` reads the
 * map of the latest delivery (null: every tool on).
 * - build({ askUser, relayTool }) takes that map for the session being opened
 *   or resumed and returns its `tools` (the relay's own: `ask_user` when a
 *   builder is given, `relay_tool` unless it is off) and its config
 *   `options` (`excludedTools`, when a built-in is off).
 * - changed() tells whether a delivery since asks for another selection, so
 *   the session is resumed with it before the turn.
 * - guard(decide) puts the refusal in front of the permission handler.
 */
export function createCopilotToolState(getSessionTools = () => null) {
  let builtWith = null;
  const latest = () => getSessionTools() || null;
  return {
    build({ askUser = null, relayTool }) {
      builtWith = latest();
      const selection = copilotToolSelection(builtWith);
      return {
        tools: [...(askUser ? [askUser()] : []), ...(selection.relayTool ? [relayTool()] : [])],
        options: selection.excludedTools.length ? { excludedTools: selection.excludedTools } : {},
      };
    },
    changed: () => !sameSessionTools(latest(), builtWith),
    guard: (decide) => guardCopilotPermission(decide, latest),
  };
}
