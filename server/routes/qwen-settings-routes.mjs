// Settings → Providers → Qwen Image (provider `qwen`): the relay's routes over
// the Qwen settings service (services/qwen-provider-settings.mjs).
//
//   GET  /api/settings/qwen       the settings: `configured` and `keyStatus`
//                                 ('configured' / 'not set'), never the key;
//                                 the workspace id, region, scope, switch,
//                                 the region table and the Frankfurt note
//   POST /api/settings/qwen       save { apiKey?, workspaceId?, region?,
//                                 scope?, enabled?, remove? } and the
//                                 image cap { imageDailyCapUsd?,
//                                 allowImagesToday? } (QWEN-5's keys; GET
//                                 answers imageDailyCapUsd,
//                                 imagesAllowedToday, imagesAllowedAt)
//   POST /api/settings/qwen/test  "Test key": the saved key against a task
//                                 id that cannot exist (costs nothing)
//
// The POSTs are the person's (shared/relay-route-policy.mjs), so an agent
// cannot lift the cap on itself. Anyone but the person (an agent, a paired
// relay's relay_info) reads the GET trimmed to whether Qwen Image is on (PEER_FIELDS). The worker never holds the key (the relay
// calls Qwen), so a new key stops nothing.

import { parseQwenSettingsUpdate } from '../services/qwen-provider-settings.mjs';
import { isPerson } from '../services/relay-principal.mjs';

// What a paired relay's key reads (relay_info: whether Qwen Image is on):
// no workspace id, region, scope, host or cap of this relay's account.
const PEER_FIELDS = Object.freeze(['provider', 'label', 'configured', 'ready', 'enabled']);

/** Every string field of a key-test verdict through `redact`. */
function redactFields(result, redact) {
  const out = { ...result };
  for (const [field, value] of Object.entries(out)) {
    if (typeof value === 'string') out[field] = redact(value);
  }
  return out;
}

function unavailable(res) {
  return res.status(501).json({ error: 'Qwen Image settings are unavailable' });
}

/**
 * @param {import('express').Express} app
 * @param {object} deps
 * @param {Function} deps.auth
 * @param {object} [deps.io]
 * @param {object} [deps.qwenSettingsService] createQwenSettingsService's
 * @param {(text: string) => string} [deps.redact] cuts saved keys out of a text
 * @param {object} [deps.qwenImageCap] the daily cap: { parse(body), read(), write(change) }
 */
export function registerQwenSettingsRoutes(app, { auth, io = null, qwenSettingsService = null, qwenImageCap = null, redact = (text) => text } = {}) {
  const service = qwenSettingsService;
  // The settings answer with the cap fields (none without a cap store).
  const withCap = (settings) => {
    if (!qwenImageCap) return settings;
    try { return { ...settings, ...qwenImageCap.read() }; } catch { return settings; }
  };

  // The cap fields a failed update had changed, written back as they were read.
  const restoreCap = (change, before) => {
    const back = { ok: true, present: true };
    if (change.dailyCapUsd !== undefined) back.dailyCapUsd = before.imageDailyCapUsd;
    if (change.allowToday !== undefined && change.allowToday !== before.imagesAllowedToday) back.allowToday = before.imagesAllowedToday;
    try { qwenImageCap.write(back); } catch {}
  };

  app.get('/api/settings/qwen', auth, (req, res) => {
    if (!service) return unavailable(res);
    res.setHeader('Cache-Control', 'no-store');
    // Anyone but the person (an agent, a paired relay) reads only whether it is on.
    if (!isPerson(req)) {
      const settings = service.describe();
      return res.json(Object.fromEntries(PEER_FIELDS.filter((key) => key in settings).map((key) => [key, settings[key]])));
    }
    return res.json(withCap(service.describe()));
  });

  app.post('/api/settings/qwen', auth, (req, res) => {
    if (!service) return unavailable(res);
    const cap = qwenImageCap ? qwenImageCap.parse(req.body) : { ok: true, present: false };
    if (!cap.ok) return res.status(400).json({ error: cap.error });
    const parsed = parseQwenSettingsUpdate(req.body);
    // The cap fields alone leave the provider settings as they are.
    const capOnly = !parsed.ok && cap.present && parsed.error === 'No Qwen Image settings update provided';
    if (!parsed.ok && !capOnly) return res.status(400).json({ error: redact(parsed.error) });
    const refuse = (result) => res.status(400).json({ error: redact(result?.error || 'Failed to update the Qwen Image settings'), code: result?.code || null });
    // Both halves are checked before either is written, and the cap is
    // written first: a cap that fails to save leaves the provider settings
    // as they were, and an update that fails after it puts the cap back.
    if (!capOnly && cap.present && typeof service.check === 'function') {
      const checked = service.check(parsed);
      if (!checked?.ok) return refuse(checked);
    }
    let capBefore = null;
    if (cap.present && !capOnly) {
      try { capBefore = qwenImageCap.read(); } catch {}
    }
    if (cap.present) {
      try {
        qwenImageCap.write(cap);
      } catch (error) {
        return res.status(500).json({ error: `The Qwen image cap was not saved, nor the other settings: ${redact(String(error?.message || error))}` });
      }
    }
    let settings;
    if (capOnly) {
      settings = service.describe();
    } else {
      let result;
      try {
        result = service.update(parsed);
      } catch (error) {
        result = { ok: false, error: String(error?.message || error) };
      }
      if (!result?.ok) {
        if (capBefore) restoreCap(cap, capBefore);
        return refuse(result);
      }
      settings = result.settings;
    }
    const payload = withCap(settings);
    io?.emit?.('qwen_settings_updated', payload);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ ok: true, ...payload });
  });

  app.post('/api/settings/qwen/test', auth, async (_req, res) => {
    if (!service) return unavailable(res);
    const result = await service.testKey();
    res.setHeader('Cache-Control', 'no-store');
    return res.status(result.verdict === 'not-ready' ? 400 : 200).json(redactFields({ ...result, error: result.error || null }, redact));
  });
}
