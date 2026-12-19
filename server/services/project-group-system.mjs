/**
 * Detaches the system makes, not a person or an agent: a group that is gone.
 *
 * - `detachGroupBySystem(projectId, { relayId, groupId, reason, relayName })`
 *   removes the project's attach of that group, in its own transaction, and
 *   writes a history row whose actor is the group's relay:
 *   `{ kind: 'relay', relayId, relayName, reason }`. Only this module builds
 *   that actor; the service's normalizeActor refuses the kind, so no route
 *   or tool can write as a relay. Reasons: `group_deleted` (the group's relay
 *   deleted it: here, or told by its notice) and `group_missing` (the group's
 *   relay answered that it no longer has it). Without an attach row nothing
 *   changes and no history is written.
 * - `historyWho(by, selfRelayId)`: who a history actor is, as a conflict text
 *   names it.
 * - `createGroupDeleteHook()`: the conversation group repository's
 *   `onGroupDeleted`. The repository is built (and its boot repair runs)
 *   before the project service, so the groups deleted until `ready(handler)`
 *   are kept in memory and handed over then; later ones go at once. The hook
 *   never throws.
 */

export const GROUP_SYSTEM_REASONS = Object.freeze(['group_deleted', 'group_missing']);

const REASON_TEXT = Object.freeze({ group_deleted: 'group deleted', group_missing: 'group missing' });
const RELAY_NAME_MAX = 120;

const text = (value) => (typeof value === 'string' ? value.trim() : '');

/** Who wrote a history row, for "changed by <who>". */
export function historyWho(by, selfRelayId = '') {
  if (!by || typeof by !== 'object') return 'someone';
  if (by.kind === 'person') {
    return by.via ? `the owner from ${by.relayName ? `relay "${by.relayName}"` : 'a paired relay'}` : 'the owner';
  }
  if (by.kind === 'relay') {
    const relay = text(by.relayName) ? `relay "${text(by.relayName)}"`
      : (!text(by.relayId) || text(by.relayId) === text(selfRelayId) ? 'this relay' : `relay ${text(by.relayId)}`);
    return `${relay} (${REASON_TEXT[by.reason] || 'group detached'})`;
  }
  return `session ${by.conversationId || '?'}${by.relayName ? ` on relay "${by.relayName}"` : ''}`;
}

/**
 * The system detach, given the service's frame: `transact` (one transaction,
 * notifications after the outermost commit), `noteChange`, `iso` (the
 * service's clock) and `json`.
 */
export function createSystemGroupDetach({ repo, transact, noteChange, iso, json }) {
  function detachGroupBySystem(projectId, { relayId, groupId, reason, relayName = '' } = {}) {
    if (!GROUP_SYSTEM_REASONS.includes(reason)) throw new Error(`detachGroupBySystem: unknown reason ${String(reason)}`);
    const relay = text(relayId);
    const group = text(groupId);
    if (!relay || !group) throw new Error('detachGroupBySystem: relayId and groupId are required');
    return transact(() => {
      const project = repo.projectById(text(projectId));
      if (!project) return { ok: true, unchanged: true, projectMissing: true };
      if (!repo.deleteGroup(project.id, relay, group)) return { ok: true, unchanged: true };
      const at = iso();
      const record = {
        kind: 'relay',
        relayId: relay,
        conversationId: null,
        calledAs: null,
        relayName: text(relayName).slice(0, RELAY_NAME_MAX),
        reason,
      };
      const historySeq = repo.insertHistory({
        project_id: project.id,
        at,
        actor_json: json(record),
        action: 'group.detach',
        milestone_id: null,
        slice_id: null,
        before_json: json({ relayId: relay, groupId: group }),
        after_json: null,
        write_id: null,
        queued_at: null,
      });
      repo.updateProject(project.id, { updated_at: at });
      noteChange({ projectId: project.id, historySeq, fromSeq: historySeq });
      return { ok: true, historySeq };
    });
  }
  return { detachGroupBySystem };
}

/** The repository's onGroupDeleted: kept until `ready(handler)`, then handed over. */
export function createGroupDeleteHook({ log = (line) => console.warn(line) } = {}) {
  let handler = null;
  const waiting = [];
  const run = (groupId) => {
    try {
      const result = handler(groupId);
      if (typeof result?.catch === 'function') result.catch((error) => log(`[projects] group delete hook: ${error?.message || error}`));
    } catch (error) {
      log(`[projects] group delete hook: ${error?.message || error}`);
    }
  };
  return {
    onGroupDeleted(groupId) {
      const id = text(groupId);
      if (!id) return;
      if (handler) run(id);
      else waiting.push(id);
    },
    /** From now on every deleted group goes to `handler`, the kept ones first. */
    ready(next) {
      if (typeof next !== 'function') throw new Error('createGroupDeleteHook: ready needs a handler');
      handler = next;
      for (const id of new Set(waiting.splice(0))) run(id);
    },
    pending: () => [...waiting],
  };
}

/**
 * What a group deleted on this relay does to this relay's projects: every
 * attach of it goes, as the relay's own detach (reason `group_deleted`).
 */
export function detachDeletedGroupLocally(service, groupId, { log = (line) => console.warn(line) } = {}) {
  const self = text(service.selfRelayId);
  let detached = 0;
  for (const projectId of service.projectsWithGroup(self, groupId)) {
    try {
      if (!service.detachGroupBySystem(projectId, { relayId: self, groupId, reason: 'group_deleted' }).unchanged) detached += 1;
    } catch (error) {
      log(`[projects] group delete hook: ${projectId}: ${error?.message || error}`);
    }
  }
  return detached;
}
