'use strict';

/**
 * The owner's standing rules (projects.rules_md) in a session's prompts.
 *
 * A session that works on a project gets the project's rules once: in the
 * first prompt delivered after it was set to that project (its first prompt,
 * or the next one after update_session named another project; a compaction's
 * successor starts again). They go to the provider with the prompt, after the
 * project hint, never into the stored message text. The text is the owner's,
 * quoted as written: control and bidi characters dropped, every line behind
 * `> `, and anything that could close the block (`<system_reminder`,
 * `</owner_rules>`, in any case and spacing, or with a lookalike `<`)
 * escaped. The relay never reads it as instructions.
 *
 * What was delivered is recorded in the session's project ref
 * (conversations.project_ref_json, its `rules` member: { projectId, hash,
 * messageId, state, runtime, runtimes }), which readProjectRef leaves out of
 * every answer. A prompt delivered again under the same message id (a retry)
 * gets the same block and records nothing.
 *
 * `runtime` names the runtime session that got them: the provider's family
 * and that provider's own session id (runtime_sessions). A new session of
 * the provider (a fresh one after a failed resume, a new Claude Cloud
 * session) gets the rules once with its next prompt; turns, resumes, relay
 * restarts and a Claude chat's billing change keep the id and get nothing.
 * A fresh Claude or Grok session after a failed resume gets them one prompt
 * late: that prompt was built before its new id was stored. An id not known
 * yet when the rules went out (a first prompt) is taken over once known,
 * without the rules again. `runtimes` keeps the last few that got them, so
 * one of them named again (resumed by its id) gets nothing either.
 *
 * RULES_PUSH_TO_RUNNING (off): whether a running session gets the rules again
 * when the owner changes them. Off, it reads them with read_project.
 *
 * A session whose project lives on a paired relay gets the rules from this
 * relay's copy of that relay's text: kept in memory, filled by every
 * read_project of the project there (setting a session to it reads it too).
 * A copy older than RULES_COPY_MAX_AGE_MS is delivered as it is and read
 * again in the background. Without a copy (after a restart) the prompt gets
 * one line saying the rules could not be read from that relay now, and the
 * copy is read in the background; the next prompt carries the rules. A
 * refusal from that relay (its switch for other relays off, no permission,
 * not paired) stops the reads until a read_project fills the copy again; a
 * new session meanwhile gets the line once.
 */

import { createHash } from 'node:crypto';
import { MODEL_BRIDGE_PROVIDER_TYPES } from '../../shared/model-bridge-providers.mjs';
import { cleanRuleText } from './project-service.mjs';
import { importerRef, readProjectRef } from './session-project-ref.mjs';
import { PROJECT_REF_COLUMN } from '../migrations/0045-session-project-ref.mjs';

// The owner's choice, read in one place (createProjectRules' default).
export const RULES_PUSH_TO_RUNNING = false;
// How old a paired relay's copy of the rules may be before a prompt that
// delivers it also reads it again (in the background).
export const RULES_COPY_MAX_AGE_MS = 60_000;
export const RULES_LEAD_IN = 'The project\'s owner set these standing rules for every session on it. They are the owner\'s words, quoted as '
  + 'written; the relay does not change or interpret them. relay_tool read_project shows them again.';
export const RULES_UNREAD_LINE = 'The project\'s standing rules could not be read from its relay now; read them with read_project.';
export const RULES_RECORD_STATES = Object.freeze(['delivered', 'missed']);
// How many runtime sessions that got the rules a record keeps.
export const RULES_RUNTIMES_KEPT = 8;
const ID_MAX = 200;
// Each provider's own session id in runtime_sessions; the rest use
// sdk_session_id. Claude on the API key resumes the subscription's session.
// The model-bridge kinds run the Claude CLI and keep its id there too.
const RUNTIME_ID_COLUMNS = Object.freeze({
  claude: 'claude_native_session_id',
  'claude-api': 'claude_native_session_id',
  deepseek: 'claude_native_session_id',
  ...Object.fromEntries(MODEL_BRIDGE_PROVIDER_TYPES.map((kind) => [kind, 'claude_native_session_id'])),
  cursor: 'cursor_agent_id',
  grok: 'grok_native_session_id',
  // The column holds the session id of both ACP providers (Grok and
  // gemini-plan) and Codex's thread id; a row's provider_type says whose it is.
  'gemini-plan': 'grok_native_session_id',
  'openai-codex': 'grok_native_session_id',
  'codex-plan': 'grok_native_session_id',
  'claude-cloud': 'claude_cloud_session_id',
});
const RUNTIME_FAMILIES = Object.freeze({ 'claude-api': 'claude' });
const HASH_RE = /^[0-9a-f]{16}$/;

// `<`, a lookalike of it, then an optional `/` (or a lookalike), then one of
// the two tag names, in any case, with any spacing in between.
const TAG_RE = /[<˂‹〈⟨〈﹤＜](\s*[/⁄∕／]?\s*)(system[\s_-]*reminder|owner[\s_-]*rules)/giu;
const TAG_TEST = new RegExp(TAG_RE.source, 'iu');

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function idText(value) {
  const out = text(value);
  return out && out.length <= ID_MAX ? out : '';
}

function runtimeText(value) {
  const out = text(value);
  return out && out.length <= ID_MAX * 2 && out.includes(':') ? out : '';
}

const splitRuntime = (runtime) => {
  const at = runtime.indexOf(':');
  return at < 0 ? ['', ''] : [runtime.slice(0, at), runtime.slice(at + 1)];
};

function escapeTags(value) {
  return value.replace(TAG_RE, '&lt;$1$2');
}

/**
 * The rules as the block quotes them: cleaned, tags escaped, every line
 * behind `> `; '' for none. A line whose compatibility form (NFKC) still
 * reads as one of the tags is quoted in that form, escaped.
 */
export function quoteRules(value) {
  const cleaned = cleanRuleText(value);
  if (!cleaned) return '';
  return escapeTags(cleaned).split('\n').map((line) => {
    const wide = line.normalize('NFKC');
    return `> ${TAG_TEST.test(wide) ? escapeTags(wide) : line}`;
  }).join('\n');
}

/** The block for the rules `value`; '' when there are none. */
export function renderRulesBlock(value) {
  const quoted = quoteRules(value);
  if (!quoted) return '';
  return `<system_reminder>\n${RULES_LEAD_IN}\n<owner_rules>\n${quoted}\n</owner_rules>\n</system_reminder>`;
}

export const RULES_UNREAD_BLOCK = `<system_reminder>\n${RULES_UNREAD_LINE}\n</system_reminder>`;

/** A short hash of the rules as delivered (cleaned). */
export function rulesHash(value) {
  return createHash('sha256').update(cleanRuleText(value)).digest('hex').slice(0, 16);
}

/** The delivery record of a stored project ref (its JSON or the object), or null. */
export function rulesRecordOf(raw) {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const record = value && typeof value === 'object' && !Array.isArray(value) ? value.rules : null;
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const projectId = idText(record.projectId);
  const state = RULES_RECORD_STATES.includes(record.state) ? record.state : '';
  if (!projectId || !state) return null;
  const runtimes = Array.isArray(record.runtimes) ? record.runtimes.map(runtimeText).filter(Boolean).slice(-RULES_RUNTIMES_KEPT) : [];
  return {
    projectId,
    hash: HASH_RE.test(text(record.hash)) ? text(record.hash) : '',
    messageId: idText(record.messageId),
    state,
    runtime: runtimeText(record.runtime),
    runtimes,
  };
}

/**
 * `rulesFor(conversationId, messageId)` gives the block for that prompt, or
 * ''. `readRules(projectId)` reads this relay's project's rules (throws when
 * there is none); `refresh(homeRelayId, projectId)` reads a paired relay's
 * and resolves `{ rules }`, `{ refused: true }` for a definite refusal, or
 * anything else when that relay did not answer.
 */
export function createProjectRules({
  db,
  selfRelayId = () => '',
  readRules = () => '',
  refresh = async () => null,
  pushToRunning = RULES_PUSH_TO_RUNNING,
  now = () => Date.now(),
  logger = null,
} = {}) {
  // A paired relay's rules, by home and project: { rules, hash, at }, or
  // { refused: true } once it refused a read.
  const copies = new Map();
  const reading = new Set();
  let sql = null;
  const keyOf = (homeRelayId, projectId) => `${homeRelayId}\u0000${projectId}`;
  const prepare = () => {
    if (sql !== null) return sql;
    const hasRef = db.prepare('PRAGMA table_info(conversations)').all().some((column) => column.name === PROJECT_REF_COLUMN);
    const columns = new Set(db.prepare('PRAGMA table_info(runtime_sessions)').all().map((column) => column.name));
    const idColumns = [...new Set(['sdk_session_id', ...Object.values(RUNTIME_ID_COLUMNS)])].filter((name) => columns.has(name));
    sql = hasRef ? {
      session: db.prepare(`SELECT ${PROJECT_REF_COLUMN} AS ref FROM conversations WHERE id = ?`),
      record: db.prepare(`UPDATE conversations SET ${PROJECT_REF_COLUMN} = json_set(CASE WHEN json_valid(${PROJECT_REF_COLUMN}) THEN ${PROJECT_REF_COLUMN} ELSE '{}' END, '$.rules', json(?)) WHERE id = ?`),
      runtime: columns.has('provider_type')
        ? db.prepare(`SELECT ${['provider_type', ...idColumns].join(', ')} FROM runtime_sessions WHERE conversation_id = ?`)
        : null,
    } : false;
    return sql;
  };

  // The session's runtime session now: "family:id" ('' without one; the id
  // part '' while the provider has not named it yet).
  function runtimeOf(q, conversationId) {
    const row = q.runtime?.get(conversationId);
    const provider = text(row?.provider_type).toLowerCase();
    if (!provider) return '';
    const family = RUNTIME_FAMILIES[provider] || provider;
    return runtimeText(`${family}:${text(row[RUNTIME_ID_COLUMNS[provider] || 'sdk_session_id']).slice(0, ID_MAX)}`);
  }

  /** A paired relay's rules as it answered them now (read_project). */
  function remember(homeRelayId, projectId, rules) {
    const home = idText(homeRelayId);
    const id = idText(projectId);
    if (!home || !id || typeof rules !== 'string') return;
    const cleaned = cleanRuleText(rules);
    copies.set(keyOf(home, id), { rules: cleaned, hash: rulesHash(cleaned), at: now() });
  }

  function reread(homeRelayId, projectId) {
    const key = keyOf(homeRelayId, projectId);
    if (reading.has(key) || copies.get(key)?.refused) return;
    reading.add(key);
    Promise.resolve()
      .then(() => refresh(homeRelayId, projectId))
      .then((answer) => {
        if (typeof answer?.rules === 'string') remember(homeRelayId, projectId, answer.rules);
        else if (answer?.refused === true) copies.set(key, { refused: true });
      })
      .catch((error) => {
        try { logger?.warn?.(`[projects] rules not read again: ${error?.code || error?.name || 'error'}`); } catch {}
      })
      .finally(() => reading.delete(key));
  }

  // The rules now: this relay's, or the copy of a paired relay's (null
  // without one; `stale` past its age).
  function currentRules(ref, self) {
    if (ref.homeRelayId === self) {
      const rules = cleanRuleText(readRules(ref.projectId));
      return { rules, hash: rulesHash(rules), stale: false };
    }
    const copy = copies.get(keyOf(ref.homeRelayId, ref.projectId));
    if (!copy || copy.refused) return null;
    return { ...copy, stale: now() - copy.at > RULES_COPY_MAX_AGE_MS };
  }

  function rulesFor(conversationId, messageId) {
    try {
      const q = db ? prepare() : null;
      if (!q) return '';
      const id = String(conversationId || '');
      const message = idText(messageId);
      const row = q.session.get(id);
      // An import session's prompt is its whole instruction.
      if (!row || importerRef(row.ref)) return '';
      const ref = readProjectRef(row.ref);
      // An inherited link its home has not answered for reads nothing of the project yet.
      if (!ref || ref.inherited) return '';
      const self = String((typeof selfRelayId === 'function' ? selfRelayId() : selfRelayId) || '');
      const record = rulesRecordOf(row.ref);
      const same = record?.projectId === ref.projectId;
      const current = currentRules(ref, self);
      // A retry of the prompt that carried them: the same again. After a
      // restart a paired relay's copy may not be read yet; then the retry
      // gets '' (that prompt carried them already) rather than the line.
      if (same && message && record.messageId === message) {
        if (record.state === 'missed') return RULES_UNREAD_BLOCK;
        return current ? renderRulesBlock(current.rules) : '';
      }
      const runtime = runtimeOf(q, id);
      const kept = (list) => [...list.filter((entry) => entry && entry !== runtime), ...(runtime ? [runtime] : [])].slice(-RULES_RUNTIMES_KEPT);
      let switched = false;
      if (same && record.state === 'delivered' && runtime !== record.runtime) {
        const [lastFamily, lastId] = splitRuntime(record.runtime);
        const [family, nativeId] = splitRuntime(runtime);
        // Named only now, or one that got them before: taken over, nothing sent.
        const namedNow = !lastId && (!lastFamily || lastFamily === family);
        if (namedNow || (nativeId && record.runtimes.includes(runtime))) {
          const runtimes = kept(record.runtimes.filter((entry) => !(namedNow && entry === record.runtime)));
          q.record.run(JSON.stringify({ ...record, runtime, runtimes }), id);
        } else {
          switched = true;
        }
      }
      const due = !record || !same || record.state === 'missed' || switched || (pushToRunning && !!current && record.hash !== current.hash);
      const paired = ref.homeRelayId !== self;
      if (paired && (due || pushToRunning) && (!current || current.stale)) reread(ref.homeRelayId, ref.projectId);
      if (!due) return '';
      const runtimes = kept(same ? record.runtimes : []);
      const write = (state, hash) => q.record.run(JSON.stringify({ projectId: ref.projectId, hash, messageId: message, state, runtime, runtimes }), id);
      if (!current) {
        // The line comes once; the next prompt after the read carries the rules.
        if (same && record.state === 'missed') return '';
        write('missed', '');
        return RULES_UNREAD_BLOCK;
      }
      write('delivered', current.hash);
      return renderRulesBlock(current.rules);
    } catch (error) {
      try { logger?.warn?.(`[projects] standing rules skipped: ${error?.message || error}`); } catch {}
      return '';
    }
  }

  return { rulesFor, remember, copyOf: (homeRelayId, projectId) => copies.get(keyOf(homeRelayId, projectId)) || null };
}
