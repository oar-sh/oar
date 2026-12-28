'use strict';

/**
 * The owner's two switches for agents and MCP servers, kept in app_settings
 * (Settings → MCP servers), both off by default:
 *
 * - `mcp_agents_may_manage`: this relay's agents may add, test, enable,
 *   edit and delete MCP servers through relay_tool (mcp-agent-tool.mjs).
 * - `mcp_agents_may_add_stdio`: they may also add or point local (stdio)
 *   servers at a program. It counts only while the first one is on.
 *
 * Set only through the person-only PUT route (mcp-server-routes.mjs); no
 * relay_tool field carries either. Read at every call, so switching off
 * refuses the agents' next call at once.
 */

export const MCP_AGENT_ACCESS_KEYS = Object.freeze({
  manage: 'mcp_agents_may_manage',
  stdio: 'mcp_agents_may_add_stdio',
});

/** `{ manage, stdio }` as booleans from what app_settings holds. */
export function readMcpAgentAccess(readSetting) {
  const on = (key) => {
    try { return String(readSetting(key) ?? '').trim() === 'true'; } catch { return false; }
  };
  const manage = on(MCP_AGENT_ACCESS_KEYS.manage);
  return { manage, stdio: on(MCP_AGENT_ACCESS_KEYS.stdio) };
}

/**
 * @param {object} options
 * @param {object} options.db   better-sqlite3 database with app_settings
 */
export function createMcpAgentAccess({ db, now = () => new Date() } = {}) {
  let sql = null;
  function statements() {
    sql ??= {
      get: db.prepare('SELECT value FROM app_settings WHERE key = ?'),
      put: db.prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'),
    };
    return sql;
  }
  const readSetting = (key) => {
    try { return statements().get.get(key)?.value ?? ''; } catch { return ''; }
  };

  return {
    /** `{ manage, stdio }`; `stdio` is what the owner set, whether manage is on or not. */
    read: () => readMcpAgentAccess(readSetting),

    /**
     * The owner sets either or both (`{ manage?, stdio? }`, booleans).
     * Answers both values. Throws a TypeError for anything else.
     */
    write(patch = {}) {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new TypeError('Send { manage?, stdio? }.');
      const keys = Object.keys(patch);
      if (!keys.length) throw new TypeError('Send manage, stdio or both.');
      for (const key of keys) {
        if (!Object.hasOwn(MCP_AGENT_ACCESS_KEYS, key)) throw new TypeError(`There is no switch ${String(key).slice(0, 40)}.`);
        if (typeof patch[key] !== 'boolean') throw new TypeError(`${key} is true or false.`);
      }
      const at = now().toISOString();
      for (const key of keys) statements().put.run(MCP_AGENT_ACCESS_KEYS[key], patch[key] ? 'true' : 'false', at);
      return this.read();
    },
  };
}
