// Gemini on the owner's Google AI plan: the `gemini-plan` provider, driven
// through the unmodified `agy` CLI over ACP. Pure ESM with no Node imports, so
// the relay, the worker and tests share one copy of the id, the labels, the
// version allow-list and the refusal codes.
//
// agy is never shipped with OAR. The user installs it with Google's own
// installer; OAR finds it, checks the exact version and the per-platform
// sha256 below before every spawn, and refuses anything else (fail closed).
// A user-clicked download of the official release asset is an open point and
// not built: a later `agy-acquire` hook would sit next to the locate step in
// server/gemini-plan/agy-binary.mjs.

export const GEMINI_PLAN_PROVIDER_ID = 'gemini-plan';
export const GEMINI_PLAN_WORKER_KIND = 'gemini-plan';
export const GEMINI_PLAN_LABEL = 'Antigravity (Google AI plan)';
export const GEMINI_PLAN_SECTION_LABEL = 'Antigravity (agy)';

// The ACP protocol version agy speaks and OAR accepts.
export const AGY_ACP_PROTOCOL_VERSION = 1;

// What OAR offers agy at initialize: no client file system, no client
// terminals (agy runs its own tools). The object form the recorded sessions used.
export const AGY_CLIENT_CAPABILITIES = Object.freeze({
  fs: Object.freeze({ readTextFile: false, writeTextFile: false }),
  terminal: false,
});

// Settings rows (app_settings), no migration.
export const GEMINI_PLAN_SETTING_KEYS = Object.freeze({
  enabled: 'gemini_plan_enabled',
  agyPath: 'gemini_plan_agy_path',
  pinCopy: 'gemini_plan_pin_copy',
  models: 'gemini_plan_models',
  enabledModels: 'gemini_plan_enabled_models',
});

// Stable refusal codes. The relay, Settings and docs name these.
export const GEMINI_PLAN_CODES = Object.freeze({
  agyMissing: 'gemini-plan.agy_missing',
  agyUnsupported: 'gemini-plan.agy_unsupported',
  agyHash: 'gemini-plan.agy_hash',
  agyWritable: 'gemini-plan.agy_writable',
  agyNotExecutable: 'gemini-plan.agy_not_executable',
  // agy started but stopped at once: its build needs CPU instructions
  // (PCLMUL and others) this processor lacks (SIGILL).
  cpuUnsupported: 'gemini-plan.cpu_unsupported',
  authenticationRequired: 'gemini-plan.authentication_required',
  quota: 'gemini-plan.quota',
  // `agy usage` has no telemetry switch: refused until the usage slice
  // settles whether it may run at all.
  usageDisabled: 'gemini-plan.usage_disabled',
  // A model that agy's terms let run only with telemetry on (see
  // geminiPlanModelNeedsTelemetry): OAR always passes --disable-telemetry.
  modelNeedsTelemetry: 'gemini-plan.model_needs_telemetry',
});

// What Settings shows for the binary: one of these, and the code it maps to.
export const AGY_STATES = Object.freeze({
  missing: 'missing',
  ok: 'ok',
  unsupported: 'unsupported',
  hash: 'hash',
  writable: 'writable',
  notExecutable: 'not_executable',
  cpuUnsupported: 'cpu_unsupported',
});

export const AGY_STATE_BY_CODE = Object.freeze({
  [GEMINI_PLAN_CODES.agyMissing]: AGY_STATES.missing,
  [GEMINI_PLAN_CODES.agyUnsupported]: AGY_STATES.unsupported,
  [GEMINI_PLAN_CODES.agyHash]: AGY_STATES.hash,
  [GEMINI_PLAN_CODES.agyWritable]: AGY_STATES.writable,
  [GEMINI_PLAN_CODES.agyNotExecutable]: AGY_STATES.notExecutable,
  [GEMINI_PLAN_CODES.cpuUnsupported]: AGY_STATES.cpuUnsupported,
});

export const GEMINI_PLAN_LOGIN_STATES = Object.freeze({
  signedIn: 'signed_in',
  signedOut: 'signed_out',
  unknown: 'unknown',
});

// Google's own install page and the commands exactly as Google writes them.
// The UI links only these hosts (fake installers have carried malware).
export const AGY_INSTALL = Object.freeze({
  docsUrl: 'https://antigravity.google/docs/install.md',
  releasesUrl: 'https://github.com/google-antigravity/antigravity-cli/releases',
  commands: Object.freeze({
    posix: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    windows: 'irm https://antigravity.google/cli/install.ps1 | iex',
  }),
});

/** The official release page of one agy version (Google's own GitHub org). */
export function agyReleaseUrl(version) {
  return `${AGY_INSTALL.releasesUrl}/tag/${encodeURIComponent(String(version || '').trim())}`;
}

/** Google's install command for a Node platform, exactly as Google writes it. */
export function agyInstallCommand(platform) {
  return platform === 'win32' ? AGY_INSTALL.commands.windows : AGY_INSTALL.commands.posix;
}

// `${os}_${arch}` as the official release assets name them.
const PLATFORM_OS = Object.freeze({ linux: 'linux', darwin: 'mac', win32: 'windows' });
const PLATFORM_ARCH = Object.freeze({ x64: 'x64', arm64: 'arm64' });

/** The allow-list platform key for a Node platform and arch, or '' when agy has no build for it. */
export function agyPlatformKey(platform, arch) {
  const os = PLATFORM_OS[platform];
  const cpu = PLATFORM_ARCH[arch];
  return os && cpu ? `${os}_${cpu}` : '';
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Exact versions only: no ranges, no "latest", no "same minor". One row per
 * version and platform. A row whose binarySha256 is not a full sha256 makes
 * that platform fail closed.
 *
 * Adding a version follows the allow-list procedure (docs, written down with
 * the live checklist): re-read the Antigravity Additional Terms, FAQ and
 * CHANGELOG; replay the ACP fixtures; run the live checklist; confirm `acp
 * --help` still lists `--disable-telemetry` and a scratch run shows no
 * telemetry host; record archive and binary hashes per platform; then add it.
 */
export const AGY_ALLOW_LIST = Object.freeze([
  // 1.6.4 (released 2026-12-24). Archive digests are the official GitHub
  // release assets'; a binary hash is the sha256 of the extracted executable
  // (`antigravity` in the tar.gz, `antigravity.exe` in the zip), the same
  // bytes as the file on Google's own download host. Only the platforms OAR
  // has run carry a binary hash; the others stay null and are refused.
  // Contract run 2026-12-26 (Linux x64, signed out): green. 1.5.24 is retired.
  agyEntry('1.6.4', 'linux_x64', '67034c90fbd89a50bf474a1031c2aef8a4af9233ee9bab085a103636cd417ff0', '043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9'),
  agyEntry('1.6.4', 'linux_arm64', 'eeade1b2b4f13bb950c1eceea202ba3ed3476ddc09a356ee442c711293361564', null),
  agyEntry('1.6.4', 'mac_x64', '9429e0cc40d6c7cca1318101afb1896cfd5ac841b27ae7100b5293fa034ef5d7', null),
  agyEntry('1.6.4', 'mac_arm64', '3efb2d78bd8f0d22fa8114b04c915b242511fe7c857ebba16ab70a7126fa5ad8', null),
  agyEntry('1.6.4', 'windows_x64', 'a8b1416142140342d262122c5047fc48a34d7dd8f9f0eb13f7454a5f528b1883', 'a96005a611213c9136a0d54c3b842076c2ee93ee7fd40455e24bd84da1203018'),
  agyEntry('1.6.4', 'windows_arm64', '6be256cb9d37cab785113119020a53035896c51cea8f431652ca4518f5c77df1', null),
]);

/**
 * CPU flags (as /proc/cpuinfo names them) an allow-listed build needs, by
 * `<version>/<platform>`. Without them agy stops at start with SIGILL
 * ("compiled with pclmul enabled, but this feature is not available on this
 * processor"), so OAR refuses before the spawn where it can read the flags
 * (Linux) and maps the SIGILL exit everywhere else.
 */
// 1.6.4 linux_x64: the features its own start-up check names (cmpxchg16b,
// mmx, pclmul, popcnt, sse, sse2, sse3, ssse3), as cpuinfo spells them.
export const AGY_CPU_FLAGS = Object.freeze({
  '1.6.4/linux_x64': Object.freeze(['cx16', 'mmx', 'pclmulqdq', 'popcnt', 'sse', 'sse2', 'pni', 'ssse3']),
});

/** The CPU flags an allow-list row needs (none known: an empty list). */
export function agyRequiredCpuFlags(entry) {
  return AGY_CPU_FLAGS[`${entry?.version}/${entry?.platform}`] || [];
}

function agyEntry(version, platform, archiveSha256, binarySha256) {
  return Object.freeze({ version, platform, archiveSha256, binarySha256 });
}

/** The versions on the allow-list, for messages ("supported: 1.6.4"). */
export function supportedAgyVersions(list = AGY_ALLOW_LIST) {
  return [...new Set(list.map((entry) => entry.version))];
}

/**
 * The allow-list row whose binary hash is `sha256` on `platformKey`, or null.
 * A row without a full hash never matches.
 */
export function findAgyAllowEntry(sha256, platformKey, list = AGY_ALLOW_LIST) {
  const digest = String(sha256 || '').toLowerCase();
  if (!SHA256_PATTERN.test(digest) || !platformKey) return null;
  return list.find((entry) => entry.platform === platformKey
    && SHA256_PATTERN.test(String(entry.binarySha256 || ''))
    && entry.binarySha256 === digest) || null;
}

/** Whether the allow-list has any verifiable row for this platform. */
export function agyPlatformListed(platformKey, list = AGY_ALLOW_LIST) {
  return list.some((entry) => entry.platform === platformKey && SHA256_PATTERN.test(String(entry.binarySha256 || '')));
}

// agy's terms (antigravity.google/terms, read for 1.6.4): "certain advanced
// third-party models (e.g. Anthropic Fable 5 and 5.1 under the consumer
// version of Antigravity) require logging and retention of your
// Interactions ... To use these models, you must enable the telemetry
// toggle." agy's own build carries no per-model flag for it (the model list
// comes from Google's server after sign-in), so the documented family is
// matched by name: a `fable` word in the model's id or display name. The
// terms say "e.g.", so the list may be longer: the live check (G6) compares
// it with a signed-in model list. The word may carry its version or effort
// glued on (fable5, claude-fable5-high), never a letter (affable, fabled).
const TELEMETRY_MODEL_PATTERN = /(?:^|[^a-z0-9])fable(?:[^a-z]|$)/i;

function modelEntryId(entry) {
  return String(typeof entry === 'string' ? entry : (entry?.modelId || entry?.id || '')).trim();
}

/**
 * Whether a model needs agy's telemetry on: an id, or a model list entry
 * (`{ modelId | id, name }`). Such a model is never offered and refused at
 * launch, since OAR always runs agy with --disable-telemetry. With `models`
 * (agy's or a saved list), an id is looked up there too, so an opaque id
 * whose entry is named for such a model is refused as well. An id the list
 * does not hold is judged by itself.
 */
export function geminiPlanModelNeedsTelemetry(model, models = null) {
  const fields = typeof model === 'string'
    ? [model]
    : [model?.modelId, model?.id, model?.name];
  if (fields.some((value) => TELEMETRY_MODEL_PATTERN.test(String(value || '')))) return true;
  if (!Array.isArray(models)) return false;
  const id = modelEntryId(model);
  if (!id) return false;
  return models.some((entry) => entry && typeof entry === 'object'
    && modelEntryId(entry) === id
    && TELEMETRY_MODEL_PATTERN.test(String(entry.name || '')));
}
