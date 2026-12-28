'use strict';

// The owner's Inbox notice of each change an agent made to this relay's MCP
// servers, their tools or their secrets (mcp-agent-changes.mjs): the
// session, the action, the server and the diff, with Dismiss. Only this
// relay's Inbox shows them: a paired relay's Inbox gets none.
//
// The diff holds field names, secret names and the literal values the owner
// reads in Settings anyway; a secret's value is never in it.

import { createMcpAgentChanges } from './mcp-agent-changes.mjs';

export const MCP_AGENT_CHANGE_KIND = 'mcp_agent_change';
// At most this many notices in one Inbox.
export const MCP_AGENT_CHANGE_ITEMS_MAX = 100;

const SHORT_TEXT = 200;
const VERBS = Object.freeze({
  create: 'added',
  update: 'changed',
  delete: 'deleted',
  accept: 'accepted the tools of',
  enable: 'switched on',
  disable: 'switched off',
  pipelines_on: 'opened to pipelines',
  pipelines_off: 'closed to pipelines',
  store: 'stored',
  replace: 'replaced',
  pending: 'asks you to accept',
  test: 'tested',
});

const toText = (value) => String(value ?? '').trim();
const clip = (value, max = SHORT_TEXT) => toText(value).slice(0, max);
const asObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

/** One Inbox item of a notice (mcp-agent-changes.mjs open() shape). */
export function mcpAgentChangeItem(change, { session } = {}) {
  const actor = asObject(change?.actor);
  const subject = clip(change?.subject, 64);
  const what = change?.kind === 'secret' ? `the secret ${subject}` : `the MCP server ${subject}`;
  const who = clip(actor.title) || 'An agent session';
  return {
    id: toText(change?.id),
    kind: MCP_AGENT_CHANGE_KIND,
    status: 'pending',
    session: session || { id: toText(actor.conversationId), title: clip(actor.title) || null, startedBy: 'agent', group: null },
    question: `${who} ${VERBS[change?.action] || 'changed'} ${what}.`,
    changeKind: toText(change?.kind),
    action: toText(change?.action),
    subject,
    diff: asObject(change?.diff),
    createdAt: change?.at || null,
  };
}

/**
 * `db`: the relay's database (migration 0086). `sessionOf(conversationId)`
 * is the Inbox's session of a conversation here.
 */
export function createMcpAgentChangeCard({ db, changes = null, sessionOf = null, logger = console } = {}) {
  const store = changes || createMcpAgentChanges({ db });

  /** The open notices as Inbox items: this relay's own Inbox only. */
  function items({ forRemote = false } = {}) {
    if (forRemote) return [];
    try {
      return store.open(MCP_AGENT_CHANGE_ITEMS_MAX).map((change) => {
        let session = null;
        try { session = sessionOf ? sessionOf(toText(change.actor?.conversationId)) : null; } catch {}
        return mcpAgentChangeItem(change, { session: session?.id ? session : null });
      });
    } catch (error) {
      logger?.warn?.(`[mcp-agents] notices unavailable: ${error?.code || error?.name || 'error'}`);
      return [];
    }
  }

  /** Dismisses `{ ids }` or `{ all: true }`: `{ ok, dismissed }`, or `{ ok: false }` for anything else. */
  function dismiss(input = {}) {
    const body = asObject(input);
    if (body.all === true) return { ok: true, dismissed: store.dismiss({ all: true }) };
    const ids = Array.isArray(body.ids) ? body.ids.filter((id) => typeof id === 'string' && id) : [];
    if (!ids.length) return { ok: false };
    return { ok: true, dismissed: store.dismiss({ ids }) };
  }

  return { items, dismiss, available: () => store.available() };
}
