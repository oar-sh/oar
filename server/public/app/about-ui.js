// ︙ → About OAR: the menu entry's label and the modal (about-view.mjs builds
// its HTML from GET /api/about).

import {
  closeSummaryModal,
  escHtml,
  getUpdateState,
  openSummaryModal,
  renderSummaryModalContent,
  setSummaryModalLoading,
} from './store.js';
import { apiFetchOrThrow, errorText } from './api-client.js';
import { openSettingsModal } from './settings-modal.js';
import { aboutMenuLabel, buildAboutModalHtml } from './about-view.mjs';
import { t } from './i18n-core.mjs';

const ABOUT_KIND = 'about';

function aboutTitle() {
  return t('general.about.title', 'About OAR');
}

/** The entry carries the running version; /api/status brings it on load. */
export function syncAboutMenuLabel(version = getUpdateState()?.runningVersion) {
  const button = document.getElementById('chat-menu-about');
  if (button) button.textContent = aboutMenuLabel(version);
}

function bindAboutModalActions() {
  const body = document.getElementById('summary-modal-body');
  const button = body?.querySelector('[data-about-open-settings]');
  if (!button) return;
  button.addEventListener('click', (event) => {
    event.preventDefault();
    closeSummaryModal();
    openSettingsModal('general');
    document.getElementById('update-auto-check-toggle')?.scrollIntoView?.({ block: 'center' });
  });
}

async function loadAboutAndRender() {
  const about = await apiFetchOrThrow('/api/about');
  if (!about) throw new Error(t('general.about.unreachable', 'The relay is not reachable right now.'));
  renderSummaryModalContent({
    title: aboutTitle(),
    subtitle: about.version ? t('general.about.versionSubtitle', 'Version {version}', { version: about.version }) : '',
    bodyHtml: buildAboutModalHtml(about),
    refresh: loadAboutAndRender,
    kind: ABOUT_KIND,
  });
  bindAboutModalActions();
  syncAboutMenuLabel(about.version);
}

export async function showAbout() {
  openSummaryModal({
    title: aboutTitle(),
    subtitle: t('common.status.loading', 'Loading…'),
    bodyHtml: `<div class="summary-loading">${escHtml(t('general.about.reading', 'Reading the relay…'))}</div>`,
    refresh: loadAboutAndRender,
    kind: ABOUT_KIND,
  });
  setSummaryModalLoading(true);
  try {
    await loadAboutAndRender();
  } catch (error) {
    renderSummaryModalContent({
      title: aboutTitle(),
      subtitle: t('general.about.loadFailed', 'Unable to load'),
      bodyHtml: `<div class="summary-error">${escHtml(errorText(error) || t('general.about.unknownError', 'Unknown error'))}</div>`,
      refresh: loadAboutAndRender,
      kind: ABOUT_KIND,
    });
  } finally {
    setSummaryModalLoading(false);
  }
}
