// Qwen Image (provider `qwen`): Alibaba Cloud Model Studio's image models,
// called with a Model Studio API key. What the relay and the UI share about
// it: the provider id, its label, the regions and their deployment scopes,
// and the workspace host a call goes to.
//
// The host belongs to the workspace: https://{workspaceId}.{region}.maas.aliyuncs.com.
// The key, the workspace and the model must come from the same region.
//
// The scope only picks the price table. Which scope a Singapore key bills
// (International or Global) is not documented; the setting says what the
// owner's account uses.

export const QWEN_PROVIDER_TYPE = 'qwen';
export const QWEN_PROVIDER_LABEL = 'Qwen Image';

export const QWEN_SCOPES = Object.freeze({
  international: Object.freeze({ id: 'international', label: 'International' }),
  global: Object.freeze({ id: 'global', label: 'Global' }),
  china: Object.freeze({ id: 'china', label: 'China Elastic Zone' }),
});

// The regions that serve qwen-image-3.5, with the scopes it runs under in
// each. The first scope is the region's default.
export const QWEN_REGIONS = Object.freeze([
  Object.freeze({ id: 'ap-southeast-1', label: 'Singapore', scopes: Object.freeze(['international', 'global']) }),
  Object.freeze({ id: 'us-east-1', label: 'US (Virginia)', scopes: Object.freeze(['global']) }),
  Object.freeze({ id: 'cn-beijing', label: 'China (Beijing)', scopes: Object.freeze(['china']) }),
  Object.freeze({ id: 'cn-hongkong', label: 'Hong Kong (China)', scopes: Object.freeze(['global']) }),
  Object.freeze({ id: 'eu-central-1', label: 'Germany (Frankfurt)', scopes: Object.freeze(['global']) }),
  Object.freeze({ id: 'ap-northeast-1', label: 'Japan (Tokyo)', scopes: Object.freeze(['global']) }),
]);

export const QWEN_REGION_IDS = Object.freeze(QWEN_REGIONS.map((region) => region.id));
export const DEFAULT_QWEN_REGION = 'ap-southeast-1';
export const DEFAULT_QWEN_SCOPE = 'international';

// What the settings say about Frankfurt (D2). Nothing more is claimed about
// where a Global request runs.
export const QWEN_FRANKFURT_NOTE = 'Frankfurt runs under the Global scope; it is not an EU-only option.';

// A workspace id is one DNS label of the host.
const WORKSPACE_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** The region entry for `id`, or null. */
export function qwenRegion(id) {
  const value = String(id || '').trim().toLowerCase();
  return QWEN_REGIONS.find((region) => region.id === value) || null;
}

// A refusal quotes at most this many characters of what was sent: a key
// pasted into the wrong field is not echoed back.
const ECHO_MAX_CHARS = 8;

/** At most ECHO_MAX_CHARS of `value`, with … when it was longer. */
function echoOf(value) {
  const text = String(value ?? '').trim();
  return text.length > ECHO_MAX_CHARS ? `${text.slice(0, ECHO_MAX_CHARS)}…` : text;
}

/** The refusal for a region that is not one of the six. */
export function qwenRegionError(value) {
  const shown = echoOf(value);
  return `Unknown Qwen region${shown ? ` "${shown}"` : ''}. Use one of: ${QWEN_REGION_IDS.join(', ')}.`;
}

/** `{ ok: true, region }` (the id) or `{ ok: false, error }` naming the six ids. */
export function parseQwenRegion(value) {
  const region = qwenRegion(value);
  return region ? { ok: true, region: region.id } : { ok: false, error: qwenRegionError(value) };
}

/** The scopes `region` offers (ids); none for an unknown region. */
export function qwenScopesForRegion(regionId) {
  return qwenRegion(regionId)?.scopes || [];
}

/** `{ ok: true, scope }` when `region` offers it, else `{ ok: false, error }`. */
export function parseQwenScope(value, regionId) {
  const scope = String(value || '').trim().toLowerCase();
  const region = qwenRegion(regionId);
  if (!region) return { ok: false, error: qwenRegionError(regionId) };
  if (!region.scopes.includes(scope)) {
    const offered = region.scopes.map((id) => `${id} (${QWEN_SCOPES[id].label})`).join(', ');
    return { ok: false, error: `${region.label} does not offer the scope "${echoOf(value)}". Use: ${offered}.` };
  }
  return { ok: true, scope };
}

/** `{ ok: true, workspaceId }` (lowercase) or `{ ok: false, error }`. */
export function parseQwenWorkspaceId(value) {
  const workspaceId = String(value ?? '').trim().toLowerCase();
  if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
    return { ok: false, error: 'The workspace id must be letters, digits and hyphens (up to 63), as Model Studio shows it.' };
  }
  return { ok: true, workspaceId };
}

/**
 * The workspace's host, `https://{workspaceId}.{region}.maas.aliyuncs.com`.
 * Throws on an unknown region (the message names the six ids) or a workspace
 * id that is no host label.
 */
export function qwenImageHost({ workspaceId, region } = {}) {
  const parsedRegion = parseQwenRegion(region);
  if (!parsedRegion.ok) throw new RangeError(parsedRegion.error);
  const parsedWorkspace = parseQwenWorkspaceId(workspaceId);
  if (!parsedWorkspace.ok) throw new RangeError(parsedWorkspace.error);
  return `https://${parsedWorkspace.workspaceId}.${parsedRegion.region}.maas.aliyuncs.com`;
}

// ---- The test hook -----------------------------------------------------------
//
// For the e2e specs only: tests/qwen-fake-preload.mjs (loaded into a test
// relay with `node --import`) is this hook's only writer, with the loopback
// URL of tests/fake-qwen-images.mjs. Nothing in the relay sets it, and no
// setting, environment variable or request reaches it. The relay takes the
// URL only when it is plain http on the loopback interface (the check of the
// Telegram test hook, server/services/telegram-bot-wiring.mjs), so the key
// can never be sent to another host through it.
export const QWEN_IMAGE_TEST_HOOK = Object.seal({ baseUrl: '' });

const TEST_HOOK_HOSTNAMES = Object.freeze(['127.0.0.1', 'localhost', '[::1]']);

/** The hook's base URL when it is a loopback http URL, else '' (Model Studio's own host). */
export function testQwenImageBaseUrl(hook = QWEN_IMAGE_TEST_HOOK) {
  let url;
  try { url = new URL(String(hook?.baseUrl || '')); } catch { return ''; }
  if (url.protocol !== 'http:' || url.username || url.password) return '';
  if (!TEST_HOOK_HOSTNAMES.includes(url.hostname)) return '';
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}

// Model Studio serves task results from Alibaba Cloud OSS buckets, e.g.
// dashscope-result-bj.oss-cn-beijing.aliyuncs.com (the Qwen-Image and
// text-to-image API references); its API hosts are under aliyuncs.com too.
// Buckets differ by region (Beijing, Singapore, ...), so the check takes any
// host under .aliyuncs.com: a relay never fetches a URL a task names on a
// host outside Alibaba Cloud's domain (a LAN address, an IP, a look-alike).
const QWEN_RESULT_DOMAIN = '.aliyuncs.com';

/**
 * Whether a task's result URL may be downloaded: HTTPS on one of Model
 * Studio's result hosts, or (the test hook set) a URL on the hook's own
 * loopback origin.
 */
export function isQwenImageDownloadUrl(value, hook = QWEN_IMAGE_TEST_HOOK) {
  let url;
  try { url = new URL(String(value || '')); } catch { return false; }
  if (url.protocol === 'https:') return !url.username && !url.password && !url.port && url.hostname.endsWith(QWEN_RESULT_DOMAIN);
  const test = testQwenImageBaseUrl(hook);
  return !!test && url.protocol === 'http:' && !url.username && !url.password && url.origin === new URL(test).origin;
}
