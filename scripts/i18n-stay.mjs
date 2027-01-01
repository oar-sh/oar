/**
 * The words a translation may keep in English (the i18n gate's "equal to
 * English" rule, scripts/i18n-rules.mjs). Not shipped. The source is the
 * translation glossary in docs/plans/i18n-terms (on the plan branch):
 *
 *   GLOBAL  section 1, "Stays as is in every language": OAR, product,
 *           provider and model names, plan names, acronyms, commands, tool
 *           names, the relay mode names; with them the format and protocol
 *           names the UI shows as names.
 *   BY_LANG the section 2 and 3 rows whose column for the language is the
 *           English term itself (a kept phrase keeps its shorter English
 *           variant: "reasoning effort, effort"), and the "stays Latin"
 *           entries of terms-<lang>.md.
 *
 * Matching ignores case, a hyphen or space inside a term, and a plural -s:
 * 'fan-out' covers fan-out, fanout and fan out (scripts/i18n-rules.mjs).
 * A word that is the same in the language by chance (a cognate) is not on
 * the list: the glossary decides, and the rule reports what it does not
 * cover.
 */

export const GLOBAL = Object.freeze([
  // Product, provider and model names, plan names.
  'OAR', 'Open Agent Relay', 'Claude', 'Claude API', 'Claude Cloud', 'Claude Code', 'Claude Console', 'Anthropic',
  'GitHub', 'GitHub Copilot', 'Copilot', 'OpenAI', 'OpenAI Image', 'ChatGPT', 'Cursor', 'Grok', 'DeepSeek', 'Codex',
  'Gemini', 'Qwen', 'Qwen Image', 'Model Studio', 'Cloudflare', 'Cloudflare Tunnel', 'Telegram', 'Slack', 'Discord',
  'tmux', 'systemd', 'npm', 'pnpm', 'Node.js', 'WSL', 'Windows', 'macOS', 'Linux', 'Max', 'Pro+',
  // Acronyms.
  'PWA', 'MCP', 'ACP', 'SDK', 'CLI', 'API', 'URL', 'ID', 'IP', 'SHA', 'USD', 'LLM',
  // Commands and git's own words, as git prints them.
  'git', 'git checkout', 'detached HEAD', 'HEAD',
  // Relay mode names.
  'ask', 'plan', 'agent', 'autopilot',
  // Format and protocol names.
  'JSON', 'YAML', 'PDF', 'Markdown', 'PNG', 'JPEG', 'WebP', 'GIF', 'SVG', 'HTTP', 'HTTPS', 'SSE', 'WebSocket', 'stdio', 'WAL',
]);

export const BY_LANG = Object.freeze({
  de: Object.freeze([
    'Agent', 'API-Key', 'Auth-Token', 'Autostart', 'Banner', 'Browser', 'Budget', 'Chat', 'Config', 'Dev-Server', 'Dialog',
    'Effort', 'Engine', 'Extension-Engine', 'Header', 'Host', 'Log', 'Pin', 'Plan', 'Plan-Board', 'Preview', 'Preview-Lane',
    'Prompt', 'Provider', 'Queue', 'Reasoning-Effort', 'Relay', 'Release', 'Release Notes', 'Remote-Relay', 'Reverse Proxy',
    'Runtime', 'SDK-Engine', 'Session', 'Settle', 'Subagent', 'Tab', 'Theme', 'Thinking', 'Token', 'Tool', 'Tunnel', 'Turn',
    'Update', 'Upload', 'Web-Relay', 'Worker', 'Workspace',
    // Kept inside a translated term: Commit-Zuschreibung (section 2),
    // Pipeline-Zugriff and Webhooks (terms-de.md).
    'Commit', 'Pipeline', 'Webhook',
    // The reviewers' calls: Reasoning as in "Modelle und Reasoning", and the
    // card name Safety check, which stays English in its other strings.
    'Reasoning', 'Safety check',
  ]),
  es: Object.freeze([
    'banner', 'chat', 'effort', 'host', 'modal', 'plan', 'preview lane', 'prompt', 'queue', 'reasoning effort', 'relay',
    'runtime', 'subagent', 'thinking', 'token', 'turn', 'worker', 'workspace',
    // Atribución de commits (section 2); webhook and settle (terms-es.md).
    'commit', 'webhook', 'settle',
    // The pipeline and bot words of the UI (the planner's ruling).
    'pipeline', 'script', 'bot', 'fan-out', 'branch', 'join', 'pick',
  ]),
  fr: Object.freeze([
    'action', 'agent', 'budget', 'chat', 'config', 'conversation', 'menu', 'message', 'note', 'notification', 'page',
    'permission', 'preview lane', 'prompt', 'queue', 'runtime', 'section', 'session', 'subagent', 'thinking', 'token',
    'tunnel', 'turn', 'worker', 'workspace',
    // Attribution des commits (section 2); pipeline and webhook (terms-fr.md).
    'commit', 'pipeline', 'webhook',
    // The pipeline and bot words of the UI (the planner's ruling), and the
    // card name Safety check, which stays English in its other strings.
    'fan-out', 'join', 'script', 'bot', 'Safety check',
  ]),
  ja: Object.freeze(['effort', 'reasoning effort', 'settle']),
  'zh-cn': Object.freeze(['token', 'worker']),
  'zh-tw': Object.freeze([
    'agent', 'dev server', 'effort', 'reasoning effort', 'runtime', 'session', 'subagent', 'token', 'tunnel', 'worker',
    'workspace',
  ]),
});

/**
 * Keys a reviewer kept on purpose against a warning rule, per rule and
 * language, so the warning list shows only the open cases.
 *
 *   same-english  words that are the language's own word as well, such as
 *                 fr «standard» (RV-FR kept it).
 *   ja-anata      the actor labels: あなた names the user as the one who
 *                 acted, there is no subject to leave out (RV-JA kept them).
 */
export const ALLOW = Object.freeze({
  'same-english': Object.freeze({
    fr: Object.freeze(['app.selectModels.reasoningStandard']),
  }),
  'ja-anata': Object.freeze({
    ja: Object.freeze([
      'media.text.fromYou', 'pipelineEditor.who.you', 'pipelines.view.actorYou', 'pipelines.view.actorYouOtherTab',
    ]),
  }),
});

/** Whether the reviewers kept this key against this rule in this language. */
export function isAllowed(rule, lang, key) {
  return ALLOW[rule]?.[lang]?.includes(key) ?? false;
}
