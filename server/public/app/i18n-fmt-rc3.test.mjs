// RC3's English, call site by call site. Every converted place that formats a
// date, time, number, amount of money, percent or relative time ("3 h ago")
// has a row: a fixed input, and what RC3 (899ffc9c) printed for it under an
// en-US and a de-DE browser. The values were made by running RC3's own code
// for that call site with the same input, locale and time zone (UTC); a row
// whose RC3 code was inline (no function of its own) says so in `rc3`.
//
// The test runs today's code with the UI in English under the same two
// browser locales (a child process each, LANG and TZ fixed) and wants RC3's
// output byte for byte. A failing row is drift: it keeps its RC3 value and
// carries `todo: { <browser>: '<slice>' }` while the owning slice fixes it; the fix removes
// the todo. A new call site adds its row (EXTRACTION CONTRACT addendum 8).
//
// The values are RC3 output, not catalog text, so they are literal here; a
// row whose output holds a whole catalog phrase carries `i18n-ignore`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const BROWSERS = ['en-US', 'de-DE'];

const ROWS = [
  {"id":"about.formatCount","site":"about-view.mjs:formatCount","mod":"about-view.mjs","call":"[0, 999, 1234567, -1234.6, null].map((v) => m.formatCount(v))","want":{"en-US":["0","999","1,234,567","-1,235","0"],"de-DE":["0","999","1,234,567","-1,235","0"]}},
  {"id":"about.formatAmount","site":"about-view.mjs:formatAmount (and fixed)","mod":"about-view.mjs","call":"[1234, 9999, 12345, 1234567, 1.5e9, 3.14159, -25000].map((v) => m.formatAmount(v))","want":{"en-US":["1,234","9,999","12.3 k","1.23 M","1.50 B","3.14","-25.0 k"],"de-DE":["1,234","9,999","12.3 k","1.23 M","1.50 B","3.14","-25.0 k"]}},
  {"id":"about.formatUsd","site":"about-view.mjs:formatUsd","mod":"about-view.mjs","call":"[0, 12.5, 1234.567].map((v) => m.formatUsd(v))","want":{"en-US":["USD 0.00","USD 12.50","USD 1234.57"],"de-DE":["USD 0.00","USD 12.50","USD 1234.57"]}},
  {"id":"about.formatBytes","site":"about-view.mjs:formatBytes","mod":"about-view.mjs","call":"[512, 1023.95, 1536, 150 * 1024, 1030060, 1048575, 5.5 * 1024 ** 3, 2 * 1024 ** 4].map((v) => m.formatBytes(v))","want":{"en-US":["512 B","1024 B","1.5 KB","150 KB","1006 KB","1024 KB","5.5 GB","2.0 TB"],"de-DE":["512 B","1024 B","1.5 KB","150 KB","1006 KB","1024 KB","5.5 GB","2.0 TB"]}},
  {"id":"about.formatUptime","site":"about-view.mjs:formatUptime","mod":"about-view.mjs","call":"[42, 125, 3 * 3600 + 4 * 60, 2 * 86400 + 5 * 3600, 1234 * 86400].map((v) => m.formatUptime(v))","want":{"en-US":["42 s","2 min","3 h 4 min","2 d 5 h","1234 d 0 h"],"de-DE":["42 s","2 min","3 h 4 min","2 d 5 h","1234 d 0 h"]}},
  {"id":"about.aboutDayLabel","site":"about-view.mjs:aboutDayLabel","mod":"about-view.mjs","call":"['2026-10-29', '2031-01-05'].map((v) => m.aboutDayLabel(v))","want":{"en-US":["Oct 29, 2026","Jan 5, 2031"],"de-DE":["Oct 29, 2026","Jan 5, 2031"]}},
  {"id":"browserLink.describePairingExpiry","site":"browser-link-settings.js:describePairingExpiry","mod":"browser-link-settings.js","call":"[90, 600, 4000].map((s) => m.describePairingExpiry(new Date(1783166400000 + s * 1000).toISOString(), 1783166400000))","want":{"en-US":["Works once, until 12:01 PM (2 min left).","Works once, until 12:10 PM (10 min left).","Works once, until 01:06 PM (67 min left)."],"de-DE":["Works once, until 12:01 (2 min left).","Works once, until 12:10 (10 min left).","Works once, until 13:06 (67 min left)."]}},
  {"id":"security.formatSecurityTimestamp","site":"security-settings.js:formatSecurityTimestamp","mod":"security-settings.js","call":"['2025-02-03T14:05:09.000Z', '2031-12-31T23:59:59.000Z'].map((v) => m.formatSecurityTimestamp(v))","want":{"en-US":["2/3/2025, 2:05:09 PM","12/31/2031, 11:59:59 PM"],"de-DE":["3.2.2025, 14:05:09","31.12.2031, 23:59:59"]}},
  {"id":"security.describeSigninExpiry","site":"security-settings.js:describeSigninExpiry","mod":"security-settings.js","call":"[90, 600, 4000].map((s) => m.describeSigninExpiry(new Date(1783166400000 + s * 1000).toISOString(), 1783166400000))","want":{"en-US":["Works once, until 12:01 PM (2 min left).","Works once, until 12:10 PM (10 min left).","Works once, until 01:06 PM (67 min left)."],"de-DE":["Works once, until 12:01 (2 min left).","Works once, until 12:10 (10 min left).","Works once, until 13:06 (67 min left)."]}},
  {"id":"composer.overCapNoticeText","site":"composer-paste.mjs:overCapNoticeText","mod":"composer-paste.mjs","call":"[[1, 6], [3, 6], [2, 1200]].map(([n, max]) => m.overCapNoticeText(n, max))","want":{"en-US":["Only 6 attachments allowed — 1 file was dropped.","Only 6 attachments allowed — 3 files were dropped.","Only 1200 attachments allowed — 2 files were dropped."],"de-DE":["Only 6 attachments allowed — 1 file was dropped.","Only 6 attachments allowed — 3 files were dropped.","Only 1200 attachments allowed — 2 files were dropped."]}},
  {"id":"fontScale.label","site":"font-scaling.js:fontScaleLabel (select options, pill, indicator)","mod":"font-scaling.js","call":"[80, 100, 110, 150].map((p) => m.fontScaleLabel(p))","rc3":"RC3 font-scaling.js wrote `${value}%` inline","want":{"en-US":["80%","100%","110%","150%"],"de-DE":["80%","100%","110%","150%"]}},
  {"id":"media.groupByMonth","site":"media-gallery-model.mjs:groupByMonth","mod":"media-gallery-model.mjs","call":"m.groupByMonth([{ timestamp: '2025-02-03T14:05:09.000Z' }, { timestamp: '2026-07-04T09:07:00.000Z' }], { timeZone: 'UTC' }).map((s) => s.label)","want":{"en-US":["February 2025","July 2026"],"de-DE":["Februar 2025","Juli 2026"]}},
  {"id":"media.formatMediaDate","site":"media-gallery-model.mjs:formatMediaDate","mod":"media-gallery-model.mjs","call":"['2025-02-03T14:05:09.000Z', '2026-07-04T09:07:00.000Z'].map((v) => m.formatMediaDate(v))","want":{"en-US":["Feb 3, 2025, 02:05 PM","Jul 4, 2026, 09:07 AM"],"de-DE":["3. Feb. 2025, 14:05","4. Juli 2026, 09:07"]}},
  {"id":"images.money","site":"openai-image-spend.mjs:formatImageMoney","mod":"openai-image-spend.mjs","call":"[0, 0.004, 1.2, 1234.5].map((v) => m.formatImageMoney(v))","want":{"en-US":["USD 0.00","USD 0.004","USD 1.20","USD 1234.50"],"de-DE":["USD 0.00","USD 0.004","USD 1.20","USD 1234.50"]}},
  {"id":"images.formatOpenAIImageUsd","site":"openai-image-spend.mjs:formatOpenAIImageUsd","mod":"openai-image-spend.mjs","call":"[0, 0.004, 1.2, 1234.5].map((v) => m.formatOpenAIImageUsd(v))","want":{"en-US":["USD 0.00","USD 0.004","USD 1.20","USD 1234.50"],"de-DE":["USD 0.00","USD 0.004","USD 1.20","USD 1234.50"]}},
  {"id":"images.settingsLine","site":"openai-image-spend.mjs:imageSpendSettingsLine (bareAmount, clockOf: the padStart spend clock)","mod":"openai-image-spend.mjs","call":"[{ capUsd: 5, spentUsd: 1.2, reservedUsd: 0.3, monthUsd: 7.8 }, { spentUsd: 0.004, monthUsd: 1234.5 }, { capUsd: 5, spentUsd: 5.2, reached: true, allowedToday: true, allowedAt: '2025-02-03T14:05:09.000Z' }].map((raw) => m.imageSpendSettingsLine(m.normalizeImageSpendState(raw)))","want":{"en-US":["Today USD 1.50 of 5.00 · USD 0.30 of it in flight · this month USD 7.80","Today USD 0.004 (no cap) · this month USD 1234.50","Today USD 5.20 of 5.00 · this month USD 0.00 · allowed past the cap today (since 14:05)"],"de-DE":["Today USD 1.50 of 5.00 · USD 0.30 of it in flight · this month USD 7.80","Today USD 0.004 (no cap) · this month USD 1234.50","Today USD 5.20 of 5.00 · this month USD 0.00 · allowed past the cap today (since 14:05)"]}},
  {"id":"images.meterHtml","site":"openai-image-spend.mjs:renderImageUsageMeterHtml (percent, aria label, warning mark)","mod":"openai-image-spend.mjs","call":"[{ capUsd: 5, spentUsd: 1.234 }, { capUsd: 2, spentUsd: 1.7, warning: true }].map((raw) => m.renderImageUsageMeterHtml(m.normalizeImageSpendState(raw))).map((html) => [/plan-usage-meter-pct\">([^<]*)</, /role=\"img\" aria-label=\"([^\"]*)\"/, /plan-usage-bar-mark\"[^>]* title=\"([^\"]*)\"/].map((re) => (html.match(re) || [])[1] ?? null))","want":{"en-US":[["25%","Today: 25% of the daily cap","80%: the warning mark"],["85%","Today: 85% of the daily cap","80%: the warning mark"]],"de-DE":[["25%","Today: 25% of the daily cap","80%: the warning mark"],["85%","Today: 85% of the daily cap","80%: the warning mark"]]}},
  {"id":"keyState.line","site":"openai-key-state.mjs:openAIKeyStateLine (clockOf)","mod":"openai-key-state.mjs","call":"[{ state: 'ok', at: '2025-02-03T14:05:09.000Z', source: 'models' }, { state: 'failed', at: '2026-07-04T09:07:00.000Z', error: 'quota' }].map((v) => m.openAIKeyStateLine(v)?.text)","want":{"en-US":["Key: the last call to OpenAI worked (model list, 2025-02-03 14:05).","Key: the last call to OpenAI failed (call, 2026-07-04 09:07): quota"],"de-DE":["Key: the last call to OpenAI worked (model list, 2025-02-03 14:05).","Key: the last call to OpenAI failed (call, 2026-07-04 09:07): quota"]}},
  {"id":"share.describeShare","site":"share-format.mjs:describeShare (age)","mod":"share-format.mjs","call":"[{ sharedSince: '2026-07-04T09:07:00.000Z', renewedAt: new Date(1783166400000 - 30 * 60000).toISOString(), lastOpenedAt: new Date(1783166400000 - 50 * 3600000).toISOString(), openCount: 4, viewerCount: 1 }, { sharedSince: '2026-06-01T00:00:00.000Z', openCount: 1, viewerCount: 2, archived: true }].map((s) => m.describeShare(s, 1783166400000))","want":{"en-US":["shared 2 h ago · new link 30 min ago · last opened 2 d ago · 4 opens · 1 viewer","shared 33 d ago · never opened · 1 open · 2 viewers · archived"],"de-DE":["shared 2 h ago · new link 30 min ago · last opened 2 d ago · 4 opens · 1 viewer","shared 33 d ago · never opened · 1 open · 2 viewers · archived"]}},
  {"id":"share.describeShareOpen","site":"share-format.mjs:describeShareOpen","mod":"share-format.mjs","call":"[{ openedAt: '2025-02-03T14:05:09.000Z', country: 'DE', ip: '203.0.113.7', viewer: '1a2b3c4d' }, { openedAt: '2026-07-04T09:07:00.000Z' }].map((o) => m.describeShareOpen(o))","want":{"en-US":["Feb 3, 2025, 2:05 PM · DE · 203.0.113.7 · viewer 1a2b3c4d","Jul 4, 2026, 9:07 AM · IP not stored"],"de-DE":["03.02.2025, 14:05 · DE · 203.0.113.7 · viewer 1a2b3c4d","04.07.2026, 09:07 · IP not stored"]}},
  {"id":"relays.formatRelativeTime","site":"remote-relays-settings.js:formatRelativeTime","mod":"remote-relays-settings.js","call":"[10, 100, 3000, 5 * 3600, 3 * 86400].map((s) => m.formatRelativeTime(new Date(1783166400000 - s * 1000).toISOString(), 1783166400000))","want":{"en-US":["just now","2 min ago","50 min ago","5 h ago","3 d ago"],"de-DE":["just now","2 min ago","50 min ago","5 h ago","3 d ago"]}}, // i18n-ignore: RC3 output, pinned byte for byte
  {"id":"share.relayAgo","site":"share-format.mjs:relayAgo","mod":"share-format.mjs","call":"[10, 100, 3000, 5 * 3600, 3 * 86400].map((s) => m.relayAgo(new Date(1783166400000 - s * 1000).toISOString(), 1783166400000))","rc3":"relayAgo takes the steps of RC3 formatRelativeTime","want":{"en-US":["just now","2 min ago","50 min ago","5 h ago","3 d ago"],"de-DE":["just now","2 min ago","50 min ago","5 h ago","3 d ago"]}}, // i18n-ignore: RC3 output, pinned byte for byte
  {"id":"store.fmtDate","site":"store.js:fmtDate (message, row and card times)","mod":"store.js","call":"['2025-02-03T14:05:09.000Z', '2031-12-31T23:59:59.000Z', '2026-07-04T09:07:00.000Z', '2025-02-03 14:05:09'].map((v) => m.fmtDate(v))","want":{"en-US":["Feb 3 02:05 PM","Dec 31 11:59 PM","Jul 4 09:07 AM","Feb 3 02:05 PM"],"de-DE":["3. Feb. 14:05","31. Dez. 23:59","4. Juli 09:07","3. Feb. 14:05"]}},
  {"id":"tasks.formatByteSize","site":"subagent-timeline-view.mjs:formatByteSize","mod":"subagent-timeline-view.mjs","call":"[500, 5000, 50000, 5e6].map((v) => m.formatByteSize(v))","want":{"en-US":["500 chars","4.9 KB","49 KB","4.8 MB"],"de-DE":["500 chars","4.9 KB","49 KB","4.8 MB"]}},
  {"id":"tasks.formatTaskTokens","site":"task-row-format.mjs:formatTaskTokens","mod":"task-row-format.mjs","call":"[999, 12345, 123456, 1234567, 123456789].map((v) => m.formatTaskTokens(v))","want":{"en-US":["999 tok","12.3k tok","123k tok","1.2M tok","123M tok"],"de-DE":["999 tok","12.3k tok","123k tok","1.2M tok","123M tok"]}},
  {"id":"transcript.formatDayLabel","site":"transcript-separators.mjs:formatDayLabel","mod":"transcript-separators.mjs","call":"['2026-07-04T08:00:00.000Z', '2026-07-03T08:00:00.000Z', '2026-06-20T08:00:00.000Z', '2025-02-03T14:05:09.000Z'].map((v) => m.formatDayLabel(v, 1783166400000))","want":{"en-US":["Today","Yesterday","Sat, Jun 20","Mon, Feb 3, 2025"],"de-DE":["Today","Yesterday","Sa., 20. Juni","Mo., 3. Feb. 2025"]}},
  {"id":"projects.formatPausedUntil","site":"projects-view.mjs:formatPausedUntil (project page and settings dates)","mod":"projects-view.mjs","call":"['2025-02-03T14:05:09.000Z', '2031-12-31T23:59:59.000Z'].map((v) => m.formatPausedUntil(v))","want":{"en-US":["Feb 3, 2025, 2:05 PM","Dec 31, 2031, 11:59 PM"],"de-DE":["03.02.2025, 14:05","31.12.2031, 23:59"]}},
  {"id":"projects.projectStateText","site":"projects-view.mjs:projectStateText","mod":"projects-view.mjs","call":"m.projectStateText({ state: 'paused', pausedUntil: '2031-12-31T23:59:59.000Z' })","want":{"en-US":"Paused until Dec 31, 2031, 11:59 PM","de-DE":"Paused until 31.12.2031, 23:59"}},
  {"id":"contextUsage.capturedAt","site":"context-usage-view.mjs:formatCapturedAt (via renderContextUsageHtml)","mod":"context-usage-view.mjs","call":"(m.renderContextUsageHtml({ capturedAt: '2025-02-03T14:05:09.000Z', totalTokens: 1000, maxTokens: 200000, categories: [] }).match(/As of the last completed turn \\(([^)]*)\\)/) || [])[1] ?? null","want":{"en-US":"2/3/2025, 2:05:09 PM","de-DE":"3.2.2025, 14:05:09"}},
  {"id":"about.backupsDateTime","site":"about-view.mjs:defaultFormatDateTime (backups row, via buildAboutModalHtml)","mod":"about-view.mjs","call":"(m.buildAboutModalHtml({ backups: { lastResult: { status: 'written', at: '2025-02-03T14:05:09.000Z', bytes: 5 * 1024 ** 2 } } }).match(/<td class=\"plan-usage-detail-value\"[^>]*>([^<]*·[^<]*)</) || [])[1] ?? null","want":{"en-US":"Feb 3, 2025, 2:05 PM · 5.0 MB","de-DE":"03.02.2025, 14:05 · 5.0 MB"}},
  {"id":"about.updateCheckedAt","site":"about-view.mjs:defaultFormatDateTime (update section, via buildAboutModalHtml)","mod":"about-view.mjs","call":"(m.buildAboutModalHtml({ update: { checkEnabled: true, lastCheckedAt: '2026-07-04T09:07:00.000Z' } }).match(/Up to date, checked ([^<]*)\\./) || [])[1] ?? null","want":{"en-US":"Jul 4, 2026, 9:07 AM","de-DE":"04.07.2026, 09:07"}},
  {"id":"images.audioCapAmount","site":"openai-audio-cap-ui.js:save (saved-cap notice)","mod":"openai-image-spend.mjs","call":"[0.5, 2, 1234.5].map((cap) => m.formatImageMoney(cap))","rc3":"RC3 openai-audio-cap-ui.js wrote `USD ${cap.toFixed(2)}` inline","want":{"en-US":["USD 0.50","USD 2.00","USD 1234.50"],"de-DE":["USD 0.50","USD 2.00","USD 1234.50"]}},
  {"id":"mcp.latencyMs","site":"mcp-servers-settings.js:buildToolsPanel (answered-in latency)","mod":"i18n-core.mjs","call":"[7, 1234, 98765].map((ms) => m.sourceFormats().fmtNumber(Number(ms) || 0, { useGrouping: false }))","rc3":"RC3 mcp-servers-settings.js wrote `${Number(test.latencyMs) || 0}` inline; the call site is DOM-bound, so the row runs its expression","want":{"en-US":["7","1234","98765"],"de-DE":["7","1234","98765"]}},
  {"id":"store.formatBytes","site":"store.js:formatBytes (attachment and file preview sizes)","mod":"store.js","call":"[0, 1023, 1536, 10.5 * 1024 ** 2, 3.25 * 1024 ** 3].map((v) => m.formatBytes(v))","want":{"en-US":["0 B","1023 B","1.5 KB","10.5 MB","3.3 GB"],"de-DE":["0 B","1023 B","1.5 KB","10.5 MB","3.3 GB"]}},
  {"id":"store.usageLine","site":"store.js:updateSessionPill (session usage line: AIC, plan credits, monthly percent)","mod":"store.js","call":"[{ aicUsed: 1234.5, planMonthlyPercentUsed: 12.3456, totalPremiumRequests: 3 }, { aicUsed: 1.005 }, { aicUsed: 2.675, totalPremiumRequests: 1 }, { planCreditsUsed: 0.1235, planMonthlyPercentUsed: 0.1235 }].map((summary) => { const els = { 'chat-title': { dataset: {}, title: '' }, 'chat-title-session-usage': { textContent: '', hidden: true } }; const get = document.getElementById; document.getElementById = (id) => els[id] || null; try { m.updateSessionPill({ id: 'c', runtimeProviderType: 'claude', sessionUsageSummary: summary }, { sdkSessionId: 's' }); return els['chat-title-session-usage'].textContent; } finally { document.getElementById = get; } })","want":{"en-US":["Session: 1234.50 AIC used · 12.346% monthly plan · 3 premium requests","Session: 1.00 AIC used","Session: 2.67 AIC used · 1 premium request","Session plan: 0.123 credits used · 0.123% monthly plan"],"de-DE":["Session: 1234.50 AIC used · 12.346% monthly plan · 3 premium requests","Session: 1.00 AIC used","Session: 2.67 AIC used · 1 premium request","Session plan: 0.123 credits used · 0.123% monthly plan"]}},
  {"id":"push.deviceTimestamp","site":"push-settings.js:formatDeviceTimestamp (device list)","mod":"i18n-core.mjs","call":"['2025-02-03T14:05:09.000Z', '2026-07-04T09:07:00.000Z'].map((v) => m.fmtDate(new Date(v), { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }))","rc3":"RC3 push-settings.js formatDeviceTimestamp returned date.toLocaleString(); the function is private, so the row runs its expression","want":{"en-US":["2/3/2025, 2:05:09 PM","7/4/2026, 9:07:00 AM"],"de-DE":["3.2.2025, 14:05:09","4.7.2026, 09:07:00"]}},
  {"id":"update.lastCheckedAt","site":"update-ui.js:renderUpdateSection (\"Last checked …\")","mod":"i18n-core.mjs","call":"['2025-02-03T14:05:09.000Z', '2026-07-04T09:07:00.000Z'].map((v) => m.fmtDate(v, { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }))","rc3":"RC3 update-ui.js wrote new Date(lastCheckedAt).toLocaleString() inline; the call site is DOM-bound, so the row runs its expression","want":{"en-US":["2/3/2025, 2:05:09 PM","7/4/2026, 9:07:00 AM"],"de-DE":["3.2.2025, 14:05:09","4.7.2026, 09:07:00"]}},
  {"id":"about.sinceDay","site":"about-view.mjs:defaultFormatDate (via buildAboutModalHtml)","mod":"about-view.mjs","call":"(m.buildAboutModalHtml({ stats: { firstConversationAt: '2025-02-03T14:05:09.000Z' } }).match(/since ([^<]*)/) || [])[1] ?? null","want":{"en-US":"Feb 3, 2025","de-DE":"03.02.2025"}},
  {"id":"cloud.formatCloudCost","site":"claude-cloud-ui.mjs:formatCloudCost (cloud task cost)","mod":"claude-cloud-ui.mjs","call":"[0.004, 0.015, 1.005, 2.675, 1234.5].map((v) => m.formatCloudCost(v))","want":{"en-US":["<$0.01","$0.01","$1.00","$2.67","$1234.50"],"de-DE":["<$0.01","$0.01","$1.00","$2.67","$1234.50"]}},
  {"id":"usage.formatAmount","site":"plan-usage-view.mjs:formatAmount (plain counts, k/M)","mod":"plan-usage-view.mjs","call":"[[1234567, 'requests'], [-2500000, 'requests'], [12345, 'requests'], [-10000, 'requests'], [9999.994, 'requests'], [1.005, 'requests'], [5, 'requests']].map(([v, u]) => m.formatAmount(v, u))","want":{"en-US":["1.2M","-2.5M","12.3k","-10.0k","9999.99","1","5"],"de-DE":["1.2M","-2.5M","12.3k","-10.0k","9999.99","1","5"]}},
  {"id":"projects.usageTokenText","site":"project-usage-modal.mjs:usageTokenText","mod":"project-usage-modal.mjs","call":"[null, 980, 1234, 12500, 99960, 123456, 999999, 3.4e6, 250e6, 2.5e9, 1.23e11].map((v) => m.usageTokenText(v))","want":{"en-US":["—","980","1.2k","12.5k","100k","123k","1000k","3.4M","250M","2.5B","123B"],"de-DE":["—","980","1.2k","12.5k","100k","123k","1000k","3.4M","250M","2.5B","123B"]}},
  {"id":"logs.formatBytes","site":"worker-log-view.mjs:formatBytes (log size)","mod":"i18n-core.mjs","call":"[0, 512, 1023, 1536, 1048575, 1048576, 5.25 * 1024 * 1024].map((value) => value < 1024 ? `${m.sourceFormats().fmtNumber(value, { useGrouping: false })} B` : value < 1024 * 1024 ? `${m.fmtFixed(value / 1024, 1)} KB` : `${m.fmtFixed(value / (1024 * 1024), 1)} MB`)","rc3":"RC3 worker-log-view.mjs formatBytes wrote `${value} B` and toFixed(1); the function is private, so the row runs its expression","want":{"en-US":["0 B","512 B","1023 B","1.5 KB","1024.0 KB","1.0 MB","5.3 MB"],"de-DE":["0 B","512 B","1023 B","1.5 KB","1024.0 KB","1.0 MB","5.3 MB"]}},
  {"id":"project.offlineShownAt","site":"project-page-ui.js:offlineText (\"shown as of 14:05\")","mod":"i18n-core.mjs","call":"['2025-02-03T14:05:09.000Z', '2026-07-04T09:07:00.000Z'].map((v) => m.fmtDate(v, { hour: '2-digit', minute: '2-digit' }))","rc3":"RC3 project-page-ui.js wrote new Date(shownAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); the function is private, so the row runs its expression","want":{"en-US":["02:05 PM","09:07 AM"],"de-DE":["14:05","09:07"]}},
];

// The child: browser globals as the other store-importing suites stub them,
// an English UI in the given browser locale, then every row's call.
const RUNNER = `
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const { FMT_APP: appDir, FMT_BROWSER: browser, FMT_ROWS: rowsJson } = process.env;
globalThis.window = { location: { pathname: '/', search: '', hash: '' }, innerHeight: 0, innerWidth: 0, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) };
globalThis.document = { documentElement: { clientHeight: 0, style: { setProperty() {} }, dataset: {} }, addEventListener() {}, getElementById() { return null; }, querySelector() { return null; }, querySelectorAll() { return []; }, createElement() { return { style: {}, classList: { add() {}, remove() {} }, setAttribute() {}, appendChild() {} }; } };
globalThis.sessionStorage = { getItem() { return ''; }, setItem() {}, removeItem() {} };
globalThis.localStorage = { getItem() { return null; }, setItem() {}, removeItem() {} };
try { Object.defineProperty(globalThis, 'navigator', { value: { language: browser, languages: [browser], userAgent: 'node' }, configurable: true }); } catch {}
const url = (file) => pathToFileURL(path.join(appDir, file)).href;
const core = await import(url('i18n-core.mjs'));
core.setActiveLocale('en', {}, browser);
const out = {};
for (const row of JSON.parse(rowsJson)) {
  try {
    const m = await import(url(row.mod));
    out[row.id] = await new Function('m', 'return (' + row.call + ');')(m);
  } catch (error) {
    out[row.id] = { error: String(error?.message || error) };
  }
}
process.stdout.write(JSON.stringify(out));
`;

function runToday(browser) {
  const posix = `${browser.replace('-', '_')}.UTF-8`;
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', RUNNER], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      ...process.env,
      TZ: 'UTC',
      LANG: posix,
      LC_ALL: posix,
      FMT_APP: APP_DIR,
      FMT_BROWSER: browser,
      FMT_ROWS: JSON.stringify(ROWS.map(({ id, mod, call }) => ({ id, mod, call }))),
    },
  });
  return JSON.parse(stdout);
}

// ICU versions differ in one space only: U+202F (narrow no-break) or a plain
// space before AM/PM. Every other byte counts, the no-break space included.
const sameSpaces = (value) => JSON.parse(JSON.stringify(value ?? null).replace(/\u202f/g, ' '));

const today = Object.fromEntries(BROWSERS.map((browser) => [browser, runToday(browser)]));

test('the table has one row per call site, each with an RC3 value under both browsers', () => {
  const ids = ROWS.map((row) => row.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const row of ROWS) {
    for (const browser of BROWSERS) assert.ok(row.want[browser] !== undefined && row.want[browser] !== null, `${row.id} ${browser}`);
  }
});

for (const row of ROWS) {
  for (const browser of BROWSERS) {
    test(`${row.site}: an English UI in a ${browser} browser prints what RC3 printed`, { todo: row.todo?.[browser] }, () => {
      const got = today[browser][row.id];
      assert.ok(!(got && typeof got === 'object' && !Array.isArray(got) && 'error' in got), `${row.id}: ${got?.error}`);
      assert.deepEqual(sameSpaces(got), sameSpaces(row.want[browser]), `${row.id} (${browser})`);
    });
  }
}
