// The About OAR modal, as HTML from a GET /api/about payload. No DOM here;
// about-ui.js opens the modal and wires it.

import { MODEL_BRIDGE_KIND_LABELS } from './model-bridge-kinds.mjs';
import { fmtDate, fmtFixed, fmtUsd, sourceFormats, t, tp } from './i18n-core.mjs';

// RC3 wrote counts, amounts, sizes, uptime and the usage day by hand, with
// toFixed or in en-US: sourceFormats() keeps that output in an English UI.

export const OAR_REPO_URL = 'https://github.com/oar-sh/oar';
export const OAR_SITE_URL = 'https://oar.sh';
export const OAR_RELEASES_URL = 'https://github.com/oar-sh/oar/releases';

const PROVIDER_STATES = Object.freeze(['online', 'idle']);

// Product names: they stay as they are in every language.
const USAGE_LABELS = Object.freeze({
  github: 'GitHub Copilot', // i18n-ignore: product name
  claude: 'Claude',
  'claude-api': 'Claude API',
  'claude-cloud': 'Claude Cloud', // i18n-ignore: product name
  cursor: 'Cursor',
  grok: 'Grok',
  deepseek: 'DeepSeek',
  ...MODEL_BRIDGE_KIND_LABELS,
  'gemini-plan': 'Antigravity (Google AI plan)', // i18n-ignore: the provider's product name, as the picker shows it
  'openai-codex': 'OpenAI API',
  'codex-plan': 'Codex',
});

const OWN_KEY_LABELS = Object.freeze({
  'byok-openai': 'OpenAI',
  'byok-anthropic': 'Anthropic',
  'byok-azure': 'Azure OpenAI', // i18n-ignore: product name
});

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** A translated text with one `{name}` slot filled by HTML: the text around it is escaped. */
function withHtml(text, name, html) {
  return String(text).split(`{${name}}`).map(esc).join(html);
}

function finite(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function aboutMenuLabel(version) {
  const text = String(version || '').trim();
  return text && text !== '0.0.0'
    ? `ℹ️ ${t('general.about.menuVersion', 'About OAR · {version}', { version: text })}`
    : `ℹ️ ${t('general.about.title', 'About OAR')}`;
}

export function formatCount(value) {
  const number = finite(value);
  return number === null ? '–' : sourceFormats().fmtNumber(Math.round(number));
}

/** Tokens and other large amounts: 1 234, 12.3 k, 4.56 M. */
export function formatAmount(value) {
  const number = finite(value);
  if (number === null) return '–';
  if (Math.abs(number) >= 1e9) return t('general.amount.billions', '{amount} B', { amount: fmtFixed(number / 1e9, 2) });
  if (Math.abs(number) >= 1e6) return t('general.amount.millions', '{amount} M', { amount: fmtFixed(number / 1e6, 2) });
  if (Math.abs(number) >= 1e4) return t('general.amount.thousands', '{amount} k', { amount: fmtFixed(number / 1e3, 1) });
  return Number.isInteger(number) ? sourceFormats().fmtNumber(number) : fmtFixed(number, 2);
}

export function formatUsd(value) {
  const number = finite(value);
  if (number === null) return '–';
  // An English UI keeps RC3's hand-made "USD 12.50" (a plain space).
  return fmtUsd(number, { useGrouping: false });
}

export function formatBytes(value) {
  const number = finite(value);
  if (number === null || number < 0) return '–';
  return sourceFormats().fmtBytes(number);
}

export function formatUptime(seconds) {
  const total = finite(seconds);
  if (total === null || total < 0) return '–';
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  if (days > 0) return t('general.uptime.daysHours', '{days} d {hours} h', { days: sourceFormats().fmtNumber(days, { useGrouping: false }), hours: sourceFormats().fmtNumber(hours) });
  if (hours > 0) return t('general.uptime.hoursMinutes', '{hours} h {minutes} min', { hours: sourceFormats().fmtNumber(hours), minutes: sourceFormats().fmtNumber(minutes) });
  if (minutes > 0) return t('general.uptime.minutes', '{minutes} min', { minutes: sourceFormats().fmtNumber(minutes) });
  return t('general.uptime.seconds', '{seconds} s', { seconds: sourceFormats().fmtNumber(Math.floor(total)) });
}

function defaultFormatDateTime(iso) {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return '–';
  return fmtDate(at, 'dateTime');
}

function defaultFormatDate(iso) {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return '–';
  return fmtDate(at, { dateStyle: 'medium' });
}

function row(label, value, { hint = '', title = '' } = {}) {
  return `<tr><td><div class="plan-usage-detail-label"><span>${esc(label)}</span>${hint ? `<span class="plan-usage-detail-hint">${esc(hint)}</span>` : ''}</div></td>`
    + `<td class="plan-usage-detail-value"${title ? ` title="${esc(title)}"` : ''}>${value}</td></tr>`;
}

function section(id, title, inner, { subtitle = '' } = {}) {
  return `<section class="plan-usage-card about-section" data-about-section="${esc(id)}">`
    + `<div class="plan-usage-card-head"><div class="plan-usage-card-titles"><span class="plan-usage-card-title">${esc(title)}</span>`
    + `${subtitle ? `<span class="plan-usage-account">${esc(subtitle)}</span>` : ''}</div></div>${inner}</section>`;
}

function table(rows) {
  return rows.length ? `<table class="plan-usage-detail-table"><tbody>${rows.join('')}</tbody></table>` : '';
}

function note(html) {
  return `<div class="plan-usage-detail-note">${html}</div>`;
}

function externalLink(href, text) {
  return `<a class="plan-usage-link" href="${esc(href)}" target="_blank" rel="noopener">${esc(text)}</a>`;
}

function providerDetails(provider) {
  const parts = [];
  if (provider.cliVersion) parts.push(`CLI ${provider.cliVersion}`);
  if (provider.sdkVersion) parts.push(`SDK ${provider.sdkVersion}`);
  return parts.join(' · ');
}

function providerStateLabel(state) {
  return state === 'online' ? t('general.providers.online', 'online') : t('general.providers.idle', 'idle');
}

function providerState(provider) {
  const state = PROVIDER_STATES.includes(provider.state) ? provider.state : 'idle';
  const workers = finite(provider.runningWorkers) || 0;
  const count = workers > 0
    ? ` · ${tp('general.providers.workers', { one: '{count} worker', other: '{count} workers' }, { count: workers })}`
    : '';
  return `<span class="about-state" data-state="${esc(state)}">${esc(providerStateLabel(state))}</span>${esc(count)}`;
}

// A token count of the token booking: "—" where no turn reported it.
function knownCount(value) {
  return value === null || value === undefined || value === '' ? null : finite(value);
}

function tokenAmount(value) {
  return knownCount(value) === null ? '—' : formatAmount(value);
}

/**
 * "Oct 29, 2026" for a `YYYY-MM-DD` day, as Check Usage writes it, joined
 * by no-break spaces so a phone never wraps inside it.
 */
export function aboutDayLabel(day) {
  const date = new Date(`${day}T00:00:00.000Z`);
  if (!day || Number.isNaN(date.getTime())) return String(day || '');
  return sourceFormats().fmtDate(date, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).replace(/ /g, '\u00a0');
}

/**
 * The all-time tokens: their sum, and the four kinds with the first day.
 * Days copied at the upgrade (Claude API, DeepSeek) hold cache writes inside
 * input, and the hint says until when.
 */
function tokenRow(label, tokens) {
  const fields = [tokens.inputTokens, tokens.outputTokens, tokens.cacheWriteTokens, tokens.cacheReadTokens];
  const known = fields.map(knownCount).filter((value) => value !== null);
  const total = known.length ? known.reduce((sum, value) => sum + value, 0) : null;
  const parts = [t('general.usage.tokenKinds', 'in {input} · out {output} · cache w {cacheWrite} · cache r {cacheRead}', {
    input: tokenAmount(tokens.inputTokens),
    output: tokenAmount(tokens.outputTokens),
    cacheWrite: tokenAmount(tokens.cacheWriteTokens),
    cacheRead: tokenAmount(tokens.cacheReadTokens),
  })];
  if (tokens.since) parts.push(t('general.usage.since', 'since {day}', { day: aboutDayLabel(tokens.since) }));
  if (tokens.backfilled) {
    parts.push(tokens.firstTurnsDay
      ? t('general.usage.backfilledBefore', 'input includes cache writes before {day}', { day: aboutDayLabel(tokens.firstTurnsDay) })
      : t('general.usage.backfilled', 'input includes cache writes (days from before the upgrade)'));
  }
  // One unbroken part: on a phone the unit stays with its number (the
  // section's values otherwise wrap anywhere, for paths).
  return row(label, `<span class="plan-usage-detail-part">${esc(tokenAmount(total))}</span>`, { hint: parts.join(' · ') });
}

function tokenRows(usage) {
  const rows = [];
  if (usage.tokens) rows.push(tokenRow(t('general.usage.tokensAllTime', 'Tokens (all time)'), usage.tokens));
  for (const entry of Array.isArray(usage.ownKeyTokens) ? usage.ownKeyTokens : []) {
    const key = OWN_KEY_LABELS[entry.billing] || String(entry.billing || '').replace(/^byok-/, '') || 'own';
    rows.push(tokenRow(t('general.usage.tokensOwnKey', 'Tokens (all time), own {key} key', { key }), entry));
  }
  return rows;
}

function usageRows(id, usage) {
  return [...providerUsageRows(id, usage), ...tokenRows(usage)];
}

function costRow(amount, hint) {
  return row(t('general.usage.cost', 'Cost'), esc(formatUsd(amount)), { hint });
}

function tokensLabel() {
  return t('general.usage.tokens', 'Tokens');
}

function providerUsageRows(id, usage) {
  if (id === 'github') {
    if (usage.premiumRequests === undefined) return [];
    return [row(t('general.usage.premiumRequests', 'Premium requests'), esc(formatAmount(usage.premiumRequests)), {
      hint: t('general.usage.overReplies', 'over {count} replies', { count: formatCount(usage.turns) }),
    })];
  }
  if (id === 'cursor') {
    if (usage.totalTokens === undefined) return [];
    return [
      row(tokensLabel(), esc(formatAmount(usage.totalTokens)), {
        hint: t('general.usage.inOutCache', '{input} in · {output} out · {cache} cache', {
          input: formatAmount(usage.inputTokens),
          output: formatAmount(usage.outputTokens),
          cache: formatAmount((finite(usage.cacheReadTokens) || 0) + (finite(usage.cacheWriteTokens) || 0)),
        }),
      }),
      costRow(usage.rawCostUsd, t('general.usage.cursorCost', 'model price over {count} runs; charged {charged}', {
        count: formatCount(usage.runs),
        charged: formatUsd(usage.chargedUsd),
      })),
    ];
  }
  if (id === 'grok') {
    if (usage.totalTokens === undefined) return [];
    return [
      row(tokensLabel(), esc(formatAmount(usage.totalTokens)), {
        hint: t('general.usage.inOut', '{input} in · {output} out', { input: formatAmount(usage.inputTokens), output: formatAmount(usage.outputTokens) }),
      }),
      costRow(usage.costUsd, t('general.usage.overTurns', 'over {count} turns', { count: formatCount(usage.turns) })),
    ];
  }
  if (id === 'claude-cloud') {
    if (usage.costUsd === undefined) return [];
    return [costRow(usage.costUsd, t('general.usage.overCloudSessions', 'over {count} cloud sessions', { count: formatCount(usage.sessions) }))];
  }
  return [];
}

function buildUpdateSection(update, formatDateTime) {
  const title = t('general.update.title', 'Updates');
  if (update.checkEnabled) {
    if (update.available && update.latestVersion) {
      const notes = externalLink(update.notesUrl || OAR_RELEASES_URL, t('general.update.releaseNotes', 'release notes'));
      return section('update', title, note(withHtml(t('general.update.latest', 'Latest: {version} · {notes}', { version: update.latestVersion }), 'notes', notes)));
    }
    return section('update', title, note(esc(update.lastCheckedAt
      ? t('general.update.upToDate', 'Up to date, checked {at}.', { at: formatDateTime(update.lastCheckedAt) })
      : t('general.update.notChecked', 'Not checked yet.'))));
  }
  if (update.checkKilled) {
    return section('update', title, note(esc(t('general.update.killed', 'Update checks are turned off on this relay ({variable}).', { variable: 'OAR_NO_UPDATE_CHECK' }))));
  }
  const settingButton = `<button type="button" class="plan-usage-link about-inline-button" data-about-open-settings>${esc(t('general.update.settingPath', 'Settings › General › Check for updates automatically'))}</button>`;
  return section('update', title, note(withHtml(
    t('general.update.off', 'Update checks are off. Turn on {setting} to see the latest version here.'),
    'setting',
    settingButton,
  )));
}

// The database backups: the last result (time, size or why not), how many of
// how many are kept, and the folder. The reasons come from the relay and stay
// as it wrote them.
function backupsRow(backups, formatDateTime) {
  const last = backups.lastResult || null;
  let value = t('general.backups.noneYet', 'none yet');
  if (last?.status === 'written') value = `${formatDateTime(last.at)} · ${formatBytes(last.bytes)}`;
  else if (last?.status === 'skipped') value = t('general.backups.skipped', 'skipped {at}: {reason}', { at: formatDateTime(last.at), reason: last.reason || '' });
  else if (last?.status === 'failed') value = t('general.backups.failed', 'failed {at}: {reason}', { at: formatDateTime(last.at), reason: last.reason || '' });
  else if (last?.status === 'busy') value = t('general.backups.busy', 'busy {at}: {reason}', { at: formatDateTime(last.at), reason: last.reason || '' });
  const kept = t('general.backups.kept', '{kept} kept of {keep}', { kept: formatCount(backups.kept), keep: formatCount(backups.keep) });
  const hint = backups.enabled === false
    ? t('general.backups.offAtStart', 'at start: off ({setting}); {kept}', { setting: 'dbBackups.enabled', kept })
    : [kept, backups.problem || backups.dir].filter(Boolean).join(' · ');
  return row(t('general.backups.label', 'Backups'), esc(value), { hint });
}

/**
 * The running workers and how many still run the code before the last deploy
 * (the relay recycles those once idle): "14, all on this build", "14, 3 on an
 * older build", or the bare count when the relay cannot tell. Empty when no
 * worker runs, so the row is left out.
 */
export function workersBuildText(workers) {
  const total = finite(workers?.total) || 0;
  if (total <= 0) return '';
  const count = formatCount(total);
  // Number(null) is 0: an unknown count must not read as "all on this build".
  const other = workers?.onOtherBuild === null || workers?.onOtherBuild === undefined ? null : finite(workers.onOtherBuild);
  if (other === null) return count;
  if (other <= 0) {
    return total === 1
      ? t('general.workers.oneOnThisBuild', '{count}, on this build', { count })
      : t('general.workers.allOnThisBuild', '{count}, all on this build', { count });
  }
  return t('general.workers.onOlderBuild', '{count}, {other} on an older build', { count, other: formatCount(other) });
}

function installLabel(method) {
  if (method === 'git-checkout') return t('general.about.gitCheckout', 'git checkout');
  if (method === 'npm-global') return t('general.about.npmPackage', 'npm package');
  return '';
}

/**
 * @param {object} about the GET /api/about payload
 * @param {object} [options]
 * @param {(iso: string) => string} [options.formatDateTime]
 * @param {(iso: string) => string} [options.formatDate]
 */
export function buildAboutModalHtml(about = {}, {
  formatDateTime = defaultFormatDateTime,
  formatDate = defaultFormatDate,
} = {}) {
  const sections = [];

  const commit = String(about.commit || '').trim();
  const install = installLabel(about.installMethod);
  const workersText = workersBuildText(about.workers);
  const uptimeLabel = t('general.about.uptime', 'Uptime');
  sections.push(section('build', 'OAR', table([
    row(t('general.about.version', 'Version'), esc(about.version || '–'), install ? { hint: install } : {}),
    ...(workersText ? [row(t('general.about.workers', 'Workers'), esc(workersText))] : []),
    ...(commit ? [row(t('general.about.commit', 'Commit'), `<code>${esc(commit.slice(0, 7))}</code>`, { title: commit })] : []),
    row(t('general.about.started', 'Started'), esc(about.startedAt ? formatDateTime(about.startedAt) : '–')),
    row(uptimeLabel, esc(formatUptime(about.uptimeSeconds))),
  ])));

  const providers = Array.isArray(about.providers) ? about.providers : [];
  sections.push(section('providers', t('general.providers.title', 'Providers'), providers.length
    ? table(providers.map((provider) => row(provider.label || provider.id, providerState(provider), { hint: providerDetails(provider) })))
      + (providers.some((provider) => provider.state === 'idle')
        ? note(esc(t('general.providers.idleNote', 'Idle: on, with no worker running right now; one starts with the next turn.')))
        : '')
    : note(esc(t('general.providers.none', 'No provider is turned on.')))));

  const stats = about.stats || {};
  const turnsByProvider = Array.isArray(stats.turnsByProvider) ? stats.turnsByProvider : [];
  const archived = finite(stats.archivedConversations) || 0;
  sections.push(section('activity', t('general.activity.title', 'Activity'), table([
    row(t('general.activity.conversations', 'Conversations'), esc(formatCount(stats.conversations)),
      archived ? { hint: t('general.activity.archived', '{count} archived', { count: formatCount(archived) }) } : {}),
    row(t('general.activity.turns', 'Turns'), esc(formatCount(stats.turns)), { hint: t('general.activity.turnsHint', 'replies written by an agent') }),
    row(t('general.activity.messages', 'Messages'), esc(formatCount(stats.messages))),
    ...turnsByProvider.map((entry) => row(t('general.activity.turnsOn', 'Turns on {provider}', { provider: entry.label || entry.id }), esc(formatCount(entry.turns)))),
  ]), { subtitle: stats.firstConversationAt ? t('general.usage.since', 'since {day}', { day: formatDate(stats.firstConversationAt) }) : '' }));

  const usage = about.usage && typeof about.usage === 'object' ? about.usage : {};
  const usageIds = Object.keys(USAGE_LABELS).filter((id) => usage[id]);
  sections.push(section('usage', t('general.usage.title', 'Usage'), (usageIds.length
    ? usageIds.map((id) => `<div class="about-usage-provider">${esc(USAGE_LABELS[id])}</div>${table(usageRows(id, usage[id]))}`).join('')
    : note(esc(t('general.usage.none', 'No provider has reported usage yet.'))))
    + note(esc(t('general.usage.explainer', 'What the providers report and this relay keeps: Copilot premium requests per reply, Cursor and Grok tokens and cost per billing cycle, Claude Cloud cost per session, and every provider\'s tokens of all time: fresh input, output, cache writes and cache reads, "—" where no turn reported one. On Claude API and DeepSeek the days from before the upgrade have cache writes inside input. The tokens stay when a chat is deleted; Check Usage shows them by day and model.')))));

  const relay = about.relay || {};
  sections.push(section('relay', t('general.relay.title', 'Relay'), table([
    row(uptimeLabel, esc(formatUptime(relay.uptimeSeconds))),
    row(t('general.relay.database', 'Database'), esc(relay.dbPath ? `${relay.dbPath} · ${formatBytes(relay.dbBytes)}` : formatBytes(relay.dbBytes)), {
      hint: t('general.relay.databaseFiles', '{file} + {wal} WAL', { file: formatBytes(relay.dbFileBytes), wal: formatBytes(relay.walBytes) }),
    }),
    row(t('general.relay.runningWorkers', 'Running workers'), esc(formatCount(relay.runningWorkers))),
    ...(about.backups ? [backupsRow(about.backups, formatDateTime)] : []),
  ])));

  sections.push(buildUpdateSection(about.update || {}, formatDateTime));

  sections.push(`<div class="about-links" data-about-section="links">${externalLink(OAR_REPO_URL, 'github.com/oar-sh/oar')}${externalLink(OAR_SITE_URL, 'oar.sh')}</div>`);

  return `<div class="about-modal">${sections.join('')}</div>`;
}
