// The commit-attribution row of the 🧠 context modal (Claude sessions only):
// what this repo folder's commits say, and a select to override the provider
// setting for the folder — the payload comes from /api/context (`attribution`).

import { escapeHtml, t } from './i18n-core.mjs';

// [short name, full label] per mode; the short name is what Inherit shows.
function modeLabels(mode) {
  switch (mode) {
    case 'vanilla': return [t('claude.attribution.vanilla', 'Vanilla'), t('claude.attribution.vanillaFull', 'Vanilla — Claude Code\'s own')];
    case 'off': return [t('claude.attribution.off', 'Off'), t('claude.attribution.offFull', 'Off — none')];
    default: return [t('claude.attribution.oar', 'OAR'), t('claude.attribution.oarFull', 'OAR — Open Agent Relay (model)')];
  }
}

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function attributionEffectText({ effectiveMode, attributionExample } = {}) {
  if (effectiveMode === 'vanilla') return t('claude.attribution.effectVanilla', 'Commits keep Claude Code\'s own attribution.');
  if (effectiveMode === 'off') return t('claude.attribution.effectOff', 'Commits and pull requests carry no attribution line.');
  const trailer = String(attributionExample || '').trim();
  return trailer
    ? t('claude.attribution.effectTrailer', 'Commits end with: {trailer}', { trailer })
    : t('claude.attribution.effectOar', 'Commits end with the Open Agent Relay trailer.');
}

// The note under the select: the folder in <code>, the effect, and when it applies.
function noteHtml(path, attribution) {
  const scope = escapeHtml(t('claude.attribution.scope', 'For every Claude session in {path}.'))
    .replace('{path}', () => `<code>${esc(path)}</code>`);
  return `${scope} ${esc(attributionEffectText(attribution))} ${esc(t('claude.attribution.applies', 'A change reaches running sessions with their next message.'))}`;
}

/**
 * @param {object|null} attribution the `attribution` field of an /api/context response
 * @returns {string} the row's HTML, or '' when the payload has no folder to speak of
 */
export function renderAttributionControlHtml(attribution) {
  if (!attribution || typeof attribution !== 'object') return '';
  const path = String(attribution.path || '').trim();
  if (!path) return '';
  const folderMode = ['oar', 'vanilla', 'off'].includes(attribution.attributionMode) ? attribution.attributionMode : '';
  const providerMode = ['oar', 'vanilla', 'off'].includes(attribution.providerMode) ? attribution.providerMode : 'oar';
  const options = [
    `<option value=""${folderMode === '' ? ' selected' : ''}>${esc(t('claude.attribution.inherit', 'Inherit (provider: {mode})', { mode: modeLabels(providerMode)[0] }))}</option>`,
    ...['oar', 'vanilla', 'off'].map((mode) => `<option value="${mode}"${folderMode === mode ? ' selected' : ''}>${esc(modeLabels(mode)[1])}</option>`),
  ].join('');
  return `
    <div class="ctx-attribution" data-workspace-root="${esc(path)}">
      <div class="ctx-attribution-row">
        <span class="ctx-attribution-label">${esc(t('claude.attribution.label', 'Commit attribution:'))}</span>
        <select id="ctx-attribution-select" class="ctx-attribution-select" aria-label="${esc(t('claude.attribution.selectLabel', 'Commit attribution for this folder'))}" data-workspace-root="${esc(path)}">${options}</select>
      </div>
      <div class="ctx-attribution-note">${noteHtml(path, attribution)}</div>
    </div>
  `;
}
