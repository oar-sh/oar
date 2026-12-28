/**
 * A delivery's respawn for a spawn-only setting: the compaction window and
 * the tool selection. The session runner keeps its process and its release;
 * this decides whether a delivery releases the idle process, keeps the record
 * of the respawn taken for it (one at most), the one-time note on the
 * message's row, and the session the fresh process resumes.
 */

import { formatAutoCompactWindowLabel } from '../../shared/auto-compact-window.mjs';
import { gatewayTokenFresh } from '../../shared/relay-credentials.mjs';
import { sameSessionTools } from './claude-session-tools.mjs';

/**
 * Whether the CLI's gateway entries (`b`, spawned with) still serve a new
 * delivery's (`a`; null: none): the same address and servers, and its token
 * not near its expiry. A new token alone (each delivery mints one) is no
 * respawn; a token that could expire within a turn is.
 */
export function sameMcpGateway(a, b, { now = Date.now() } = {}) {
  const key = (value) => (value?.servers?.length
    ? JSON.stringify([value.url, value.servers.map((server) => [server.name, server.timeoutMs ?? null, server.tools ?? null]).sort()])
    : '');
  return key(a) === key(b) && (!key(b) || gatewayTokenFresh(b.token, { now }));
}

/**
 * This delivery's own record: a window or tools respawn taken for it (one at
 * most). `note()` posts its line; `resume()` names the session to resume.
 */
export function createDeliveryRespawn({ message, publisher }) {
  const delivery = { windowRespawn: null, toolsRespawn: null };
  // Its note goes on this message's row, once, whichever delivery's spawn
  // the message then runs on.
  let respawnNoted = false;
  delivery.note = () => {
    if (delivery.toolsRespawn && !respawnNoted) {
      respawnNoted = true;
      publisher.postActivity(message, 'Restarted the session to apply the tool selection');
      return;
    }
    if (!delivery.windowRespawn || respawnNoted) return;
    respawnNoted = true;
    const { from, to } = delivery.windowRespawn;
    publisher.postActivity(
      message,
      `Restarted the session to apply the compaction window (${formatAutoCompactWindowLabel(from)} → ${formatAutoCompactWindowLabel(to)})`,
      null,
      { kind: 'compact_window_respawn', from, to },
    );
  };
  // A window or tools respawn resumes the session the released process ran.
  delivery.resume = () => delivery.windowRespawn?.resume || delivery.toolsRespawn?.resume || '';
  return delivery;
}

/**
 * The release reason when the running process `proc` was built with another
 * window or tool selection than now ('' when none): it records the respawn
 * on `delivery`. `canRelease` is asked only when a setting differs.
 */
export function takeSettingsRespawn(delivery, proc, { autoCompactWindow, getSessionTools, getMcpGateway = () => null, canRelease }) {
  // The window is spawn-only: a running CLI ignores a flag-layer
  // autoCompactWindow in either direction (probe 2026-10-03). A changed
  // window is applied by releasing the process the way an idle release does
  // and letting this delivery cold-start a fresh one on the same session.
  // Nothing else is set on the old process first — the new one is spawned
  // with every current setting. Blocked (background work), the delivery
  // runs on the old process and the next turn-opening one tries again.
  if (autoCompactWindow !== proc.autoCompactWindow && !delivery.windowRespawn && canRelease()) {
    delivery.windowRespawn = { from: proc.autoCompactWindow, to: autoCompactWindow, resume: String(proc.nativeSessionId || '').trim() };
    return 'compact-window';
  }

  // The tool selection is spawn-only as well (the relay server's tools,
  // disallowedTools): a changed map releases the idle process and this
  // delivery resumes the session on a fresh one. Busy, the turn runs with
  // the old tools and the next turn-opening delivery tries again.
  // The MCP gateway's entries are spawn-only too (claude-mcp-servers.mjs).
  const toolsChanged = !sameSessionTools(getSessionTools() || null, proc.sessionTools) || !sameMcpGateway(getMcpGateway() || null, proc.mcpGateway || null);
  if (toolsChanged && !delivery.windowRespawn && !delivery.toolsRespawn && canRelease()) {
    delivery.toolsRespawn = { resume: String(proc.nativeSessionId || '').trim() };
    return 'session-tools';
  }
  return '';
}
