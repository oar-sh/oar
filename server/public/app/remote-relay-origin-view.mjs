// Provenance of work another relay's agent started here: the badge on a user
// bubble ("↗ from win-test · “report builder” · claude-sonnet-5", linking back
// to the source session) and the line in the sidebar row's ⓘ menu of a
// conversation such an agent created. Both read the `origin` the relay stores
// with the message or conversation (docs/plans/2026-09-27-remote-relays.md §4).
//
// An agent on THIS relay can start sessions too. Such an origin carries
// `local: true` and names the conversation the agent runs in: the header
// marker then reads "via agent · “title”" and opens that conversation inside the app
// (window.openOriginConversation, journal-view.js) instead of linking to
// another relay. An origin without `local` renders exactly as before.

import { remoteConversationUrl } from './remote-relay-shared.mjs';
import { chatMetaLabelHtml } from './chat-header-meta.mjs';
import { pipelineSessionRefAnswer } from './pipeline-session-ref.mjs';
import { t } from './i18n-core.mjs';

// common.sep.*: a language sets its own list, clause and label punctuation
// ("a, b", "label: value"); English keeps RC3's.
const sepList = (items) => (items.length ? items.map((item) => String(item ?? '')).reduce((a, b) => t('common.sep.list', '{a}, {b}', { a, b })) : '');

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

// How much of the other conversation's title a marker carries; CSS ellipsis
// takes over where the row is narrower than that.
export const ORIGIN_TITLE_MAX_SIDEBAR = 28;
export const ORIGIN_TITLE_MAX = 60;

/** "a long conversation tit…": at most `max` characters, one line. */
export function truncateOriginTitle(value, max = ORIGIN_TITLE_MAX) {
  const text = oneLine(value);
  const limit = Math.max(2, Math.floor(Number(max)) || ORIGIN_TITLE_MAX);
  // By code point, so an emoji is never cut in half.
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  return `${chars.slice(0, limit - 1).join('').trimEnd()}…`;
}

/** True for the origin of work an agent on this relay started. */
export function isLocalAgentOrigin(raw) {
  return !!raw && typeof raw === 'object' && !Array.isArray(raw) && raw.local === true;
}

function knownConversation(conversations, id) {
  if (!id || !conversations || typeof conversations !== 'object') return null;
  const found = Object.prototype.hasOwnProperty.call(conversations, id) ? conversations[id] : null;
  return found && typeof found === 'object' ? found : null;
}

/**
 * What a local origin shows, or null when the origin is not a local one.
 * `conversations` is the browser's list by id: the marker is a link only while
 * the orchestrating conversation is in it, and shows that conversation's
 * current title (the origin stores the one it had at creation). `ownId` is the
 * conversation the marker sits on, which never links to itself.
 */
export function localAgentOriginModel(origin, {
  conversations = null,
  ownId = '',
  linkable = true,
  maxTitleLength = ORIGIN_TITLE_MAX,
} = {}) {
  if (!isLocalAgentOrigin(origin)) return null;
  const conversationId = oneLine(origin.conversationId);
  const known = conversationId !== oneLine(ownId) ? knownConversation(conversations, conversationId) : null;
  const fullTitle = oneLine(known?.title) || oneLine(origin.conversationTitle);
  const title = truncateOriginTitle(fullTitle, maxTitleLength);
  return {
    conversationId,
    fullTitle,
    title,
    model: oneLine(origin.model),
    text: title ? t('relays.origin.viaAgentTitle', 'via agent · “{title}”', { title }) : t('relays.origin.viaAgent', 'via agent'),
    linkable: linkable !== false && !!known,
  };
}

// A button while the orchestrating conversation can be opened, plain text
// otherwise. `tooltip` is a full sentence.
function localAgentElementHtml(model, { className, text = model.text, tooltip, labelHtml = null }) {
  const label = labelHtml ?? escapeHtml(text);
  if (model.linkable) {
    return `<button type="button" class="${className}" data-origin-conversation-id="${escapeHtml(model.conversationId)}" title="${escapeHtml(t('relays.origin.opensConversation', '{tooltip} Opens that conversation.', { tooltip }))}" onclick="openOriginConversation(event, this)">${label}</button>`;
  }
  return `<span class="${className}" title="${escapeHtml(tooltip)}">${label}</span>`;
}

function startedByTooltip(model) {
  return model.fullTitle
    ? t('relays.origin.startedInTitle', 'Started by an agent in “{title}”.', { title: model.fullTitle })
    : t('relays.origin.startedInOther', 'Started by an agent in another conversation on this relay.');
}

/** The display fields of an `origin`, or null when it names no relay. */
export function normalizeRemoteOrigin(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const relayName = oneLine(raw.relayName);
  const relayId = oneLine(raw.relayId);
  if (!relayName && !relayId) return null;
  const relayUrl = oneLine(raw.relayUrl);
  // Origin binding: only an origin the relay verified (the paired relay
  // signed in with its own key) names its relay for sure; anything else is
  // a claim: tagged "claimed", and its address is never a link.
  const verified = raw.verified === true;
  return {
    relayName: relayName || relayId,
    relayUrl: verified && /^https?:\/\//i.test(relayUrl) ? relayUrl : '',
    conversationId: oneLine(raw.conversationId),
    conversationTitle: oneLine(raw.conversationTitle),
    model: oneLine(raw.model),
    verified,
  };
}

export function claimedOriginTooltip() {
  return t('relays.origin.claimedTooltip', 'Claimed, not verified: the sending relay did not sign in with a key of its own (an older OAR, or no confirmed key yet). The prompt opens nothing here. Re-pair in Settings → Relays to fix it.');
}

export function remoteOriginBadgeText(origin, options = {}) {
  const local = localAgentOriginModel(origin, options);
  if (local) return local.model ? `${local.text} · ${local.model}` : local.text;
  const normalized = normalizeRemoteOrigin(origin);
  if (!normalized) return '';
  const parts = [t('relays.origin.from', '↗ from {relay}', { relay: normalized.relayName })];
  if (normalized.conversationTitle) parts.push(`“${normalized.conversationTitle}”`);
  if (normalized.model) parts.push(normalized.model);
  return parts.join(' · ');
}

/** `<relayUrl>/?conv=<conversationId>`, or '' when the origin has no URL. */
export function remoteOriginLink(origin) {
  const normalized = normalizeRemoteOrigin(origin);
  if (!normalized?.relayUrl) return '';
  return remoteConversationUrl(normalized.relayUrl, normalized.conversationId);
}

/**
 * The badge row that sits above a user bubble's text. `linkable: false` (the
 * shared read-only view) renders it without the link to the other relay.
 * `conversations` (the browser's list by id) lets a local agent's badge open
 * the conversation that agent runs in.
 */
export function renderRemoteOriginBadgeHtml(origin, { linkable = true, conversations = null } = {}) {
  const local = localAgentOriginModel(origin, { conversations, linkable });
  if (local) {
    const badge = localAgentElementHtml(local, {
      className: 'msg-origin-badge msg-origin-agent',
      text: remoteOriginBadgeText(origin, { conversations }),
      tooltip: local.fullTitle
        ? t('relays.origin.sentInTitle', 'Sent by an agent in “{title}”.', { title: local.fullTitle })
        : t('relays.origin.sentInOther', 'Sent by an agent in another conversation on this relay.'),
    });
    return `<div class="msg-origin">${badge}</div>`;
  }
  const normalized = normalizeRemoteOrigin(origin);
  if (!normalized) return '';
  const label = escapeHtml(remoteOriginBadgeText(normalized));
  const href = linkable ? remoteOriginLink(normalized) : '';
  const relay = normalized.relayName;
  if (!normalized.verified) {
    return `<div class="msg-origin"><span class="msg-origin-badge msg-origin-claimed" title="${escapeHtml(claimedOriginTooltip())}">${label} <span class="msg-origin-claimed-tag">${escapeHtml(t('relays.origin.claimed', 'claimed'))}</span></span></div>`;
  }
  if (href) {
    return `<div class="msg-origin"><a class="msg-origin-badge" href="${escapeHtml(href)}" target="_blank" rel="noopener" title="${escapeHtml(t('relays.origin.sentOnRelayOpens', 'Sent by an agent on relay {relay}. Opens its session there.', { relay }))}">${label}</a></div>`;
  }
  return `<div class="msg-origin"><span class="msg-origin-badge" title="${escapeHtml(t('relays.origin.sentOnRelay', 'Sent by an agent on relay {relay}.', { relay }))}">${label}</span></div>`;
}

/**
 * The line of the sidebar row's ⓘ menu for a conversation an agent created,
 * or null. Plain text, for the menu to escape:
 * - an agent on this relay: `{ kind: 'local', label: 'Started by an agent in
 *   “title”', conversationId, linkable }` with the whole title, never cut;
 *   while linkable, the line opens that conversation;
 * - another relay's agent: `{ kind: 'remote', label: 'Started by an agent on
 *   relay “name”', href }`; with an href, the line opens its session there.
 * - a pipeline's executor session: `{ kind: 'pipeline', label: 'Pipeline
 *   key, run n, step segment', pipelineId, runId, href }`; the line opens the
 *   pipeline's run.
 * `linkable: false` (the shared view) gives lines without an action.
 */
export function conversationOriginInfo(conversation, { conversations = null, linkable = true } = {}) {
  const pipeline = pipelineSessionRefAnswer(conversation?.pipelineRef);
  if (pipeline) {
    return { kind: 'pipeline', label: pipeline.text, pipelineId: pipeline.pipelineId, runId: pipeline.runId, href: linkable !== false ? pipeline.link : '' };
  }
  const local = localAgentOriginModel(conversation?.origin, { conversations, linkable, ownId: conversation?.id });
  if (local) {
    return {
      kind: 'local',
      // The whole title: the menu wraps its lines, and nothing else in the
      // list shows it.
      label: local.fullTitle ? t('relays.origin.menuStartedInTitle', 'Started by an agent in “{title}”', { title: local.fullTitle })
        : t('relays.origin.menuStartedInOther', 'Started by an agent in another conversation'),
      conversationId: local.conversationId,
      linkable: local.linkable,
    };
  }
  const normalized = normalizeRemoteOrigin(conversation?.origin);
  if (!normalized) return null;
  return {
    kind: 'remote',
    label: normalized.verified
      ? t('relays.origin.menuStartedOnRelay', 'Started by an agent on relay “{relay}”', { relay: normalized.relayName })
      : t('relays.origin.menuStartedClaimed', 'Started by an agent claiming to be relay “{relay}” (unverified)', { relay: normalized.relayName }),
    href: linkable !== false ? remoteOriginLink(normalized) : '',
  };
}

/** The phone's short header label: "↗ title" (the sidebar's length), or "↗ agent". */
export function conversationHeaderOriginShortText(model) {
  if (!model) return '';
  const title = truncateOriginTitle(model.fullTitle, ORIGIN_TITLE_MAX_SIDEBAR);
  return title ? `↗ ${title}` : t('relays.origin.shortAgent', '↗ agent');
}

/**
 * The same marker for the conversation header, with room for more of the
 * title. Only a local origin has one; '' for everything else. It carries a
 * long and a short label (chat-header-meta.mjs); CSS shows one of them. A
 * pipeline's executor session shows its pipeline, run and step instead,
 * a link that opens the pipeline here.
 */
export function renderConversationHeaderOriginHtml(conversation, { conversations = null, linkable = true } = {}) {
  const pipeline = pipelineSessionRefAnswer(conversation?.pipelineRef);
  if (pipeline) {
    const labelHtml = chatMetaLabelHtml(escapeHtml(pipeline.text), escapeHtml(`⚙ ${pipeline.pipelineKey}${pipeline.run ? ` #${pipeline.run}` : ''}`));
    // From the reference's fields, not from its (translatable) text.
    const step = sepList([
      pipeline.run ? t('relays.origin.pipelineRun', 'run {run}', { run: pipeline.run }) : '',
      pipeline.segment ? t('relays.origin.pipelineStep', 'step {segment}', { segment: pipeline.segment }) : '',
    ].filter(Boolean));
    const tooltip = step
      ? t('relays.origin.pipelineStartedFor', 'Started by pipeline {key} for {step}.', { key: pipeline.pipelineKey, step })
      : t('relays.origin.pipelineStarted', 'Started by pipeline {key}.', { key: pipeline.pipelineKey });
    if (linkable === false) return `<span class="conv-origin-agent conv-origin-pipeline" title="${escapeHtml(tooltip)}">${labelHtml}</span>`;
    return `<a class="conv-origin-agent conv-origin-pipeline" href="${escapeHtml(pipeline.link)}" data-pipeline-id="${escapeHtml(pipeline.pipelineId)}" title="${escapeHtml(t('relays.origin.opensPipeline', '{tooltip} Opens the pipeline.', { tooltip }))}" onclick="if(window.togglePipelinesView){event.preventDefault();window.togglePipelinesView({focus:this.dataset.pipelineId});}">${labelHtml}</a>`;
  }
  const local = localAgentOriginModel(conversation?.origin, { conversations, linkable, ownId: conversation?.id });
  if (!local) return '';
  const labelHtml = chatMetaLabelHtml(escapeHtml(local.text), escapeHtml(conversationHeaderOriginShortText(local)));
  return localAgentElementHtml(local, { className: 'conv-origin-agent', tooltip: startedByTooltip(local), labelHtml });
}
