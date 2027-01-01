// The English of a catalog key for Playwright specs, the same helper the
// unit tests use: expect(locator).toHaveText(tEn('general.about.title')).
// Specs run in English (playwright.config.mjs pins locale en-US).
export { tEn, escapeRe, englishCatalog } from '../server/public/app/i18n-test-helper.mjs';
