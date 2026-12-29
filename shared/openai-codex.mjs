// OpenAI chats on the Codex engine: the `openai-codex` provider, driven over
// `codex app-server` (JSON-RPC on stdio). Pure ESM with no Node imports, so the
// relay, the worker and tests share one copy of the id, the pinned version, the
// refusal codes and the allow-list of every file of the pinned build.
//
// Codex is never bundled with OAR and never taken from PATH. The relay installs
// the exact pin from server/agent-sdks/codex/ into its agent-SDK store (the
// host's platform package only) and, before every spawn, checks every file of
// that platform's vendor folder against the table below: the same set of
// files, each with its sha256. A platform without a row fails closed.
//
// A pin bump: read the release notes, regenerate the app-server schema fixture
// (scripts/codex-schema-fixture.mjs) and diff it, run the fake-upstream proof,
// record every file's hash from the lockfile-verified tarballs, then add the
// row here and bump server/agent-sdks/codex/pin.json in the same commit.

export const OPENAI_CODEX_PROVIDER_ID = 'openai-codex';
export const OPENAI_CODEX_WORKER_KIND = 'openai-codex';
export const OPENAI_CODEX_LABEL = 'OpenAI API';
export const OPENAI_CODEX_SDK_ID = 'codex';

// Codex on the person's ChatGPT plan (`codex-plan`, "Codex" in New Chat): the
// same worker in plan mode, signed in through Settings, no key and no tap.
// It binds as itself, never as openai-codex or openai.
export const CODEX_PLAN_PROVIDER_ID = 'codex-plan';
export const CODEX_PLAN_WORKER_KIND = 'codex-plan';
export const CODEX_PLAN_LABEL = 'Codex';
// Its settings rows: the switch (on by default once signed in) and the models
// Select Models has on (none stored: every model the account lists).
export const CODEX_PLAN_SETTINGS = Object.freeze({
  enabled: 'codex_plan_enabled',
  enabledModels: 'codex_plan_enabled_models',
});
// The mode the launch hands the worker (OPENAI_CODEX_WORKER_ENV.mode).
export const CODEX_PLAN_MODE = 'plan';

/** Whether a worker kind or provider runs the Codex worker (openai-codex or codex-plan). */
export function isCodexWorkerKind(value) {
  const kind = String(value || '').trim().toLowerCase();
  return kind === OPENAI_CODEX_WORKER_KIND || kind === CODEX_PLAN_WORKER_KIND;
}
export const OPENAI_CODEX_PACKAGE = '@openai/codex';
export const OPENAI_CODEX_VERSION = '0.174.0';

// The name Codex sends upstream as its originator, and the clientInfo OAR
// registers at initialize: neutral, nothing about the relay or its owner.
export const OPENAI_CODEX_CLIENT_INFO = Object.freeze({ name: 'oar', title: 'OAR', version: '1' });

// The variables the launch sets for the worker (codex-worker-launch.mjs) and
// the worker reads once (codex-session-worker.mjs). The key is the relay's
// OpenAI key, through the secret file under tmux.
export const OPENAI_CODEX_WORKER_ENV = Object.freeze({
  apiKey: 'MODEL_BRIDGE_API_KEY',
  model: 'OPENAI_CODEX_RELAY_MODEL',
  baseUrl: 'OPENAI_CODEX_BASE_URL',
  // 'plan' for codex-plan: no key, no tap, the plan home's own sign-in.
  mode: 'OPENAI_CODEX_MODE',
  // A billing switch's launch: the thread this worker resumes before it takes
  // work (an id, no secret). Absent on every other launch.
  billingResume: 'OPENAI_CODEX_BILLING_RESUME',
});

// Stable refusal codes. The relay, Settings and docs name these.
export const OPENAI_CODEX_CODES = Object.freeze({
  sdkMissing: 'openai-codex.sdk_missing',
  unsupported: 'openai-codex.unsupported',
  hash: 'openai-codex.hash',
  writable: 'openai-codex.writable',
  notExecutable: 'openai-codex.not_executable',
  version: 'openai-codex.version',
  foreignConfig: 'openai-codex.foreign_config',
  keyMissing: 'openai-codex.key_missing',
});

// npm's platform package names, `@openai/codex-<platform>-<arch>`, and the
// Rust target triple of the vendor folder inside each.
const PLATFORM_TRIPLES = Object.freeze({
  'linux-x64': 'x86_64-unknown-linux-musl',
  'linux-arm64': 'aarch64-unknown-linux-musl',
  'darwin-x64': 'x86_64-apple-darwin',
  'darwin-arm64': 'aarch64-apple-darwin',
  'win32-x64': 'x86_64-pc-windows-msvc',
  'win32-arm64': 'aarch64-pc-windows-msvc',
});

/** `<platform>-<arch>` as the platform packages name it, or '' when Codex has no build for it. */
export function codexPlatformKey(platform, arch) {
  const key = `${platform}-${arch}`;
  return Object.prototype.hasOwnProperty.call(PLATFORM_TRIPLES, key) ? key : '';
}

/** The platform package (`@openai/codex-linux-x64`) and its vendor folder, relative to the store folder. */
export function codexVendorRel(platformKey) {
  const triple = PLATFORM_TRIPLES[platformKey];
  if (!triple) return null;
  return Object.freeze({
    packageName: `${OPENAI_CODEX_PACKAGE}-${platformKey}`,
    vendorDir: `node_modules/${OPENAI_CODEX_PACKAGE}-${platformKey}/vendor/${triple}`,
    triple,
  });
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

function codexEntry(version, platform, entrypoint, files) {
  const table = Object.freeze(Object.fromEntries(files));
  return Object.freeze({
    version,
    platform,
    triple: PLATFORM_TRIPLES[platform],
    entrypoint,
    binarySha256: table[entrypoint],
    files: table,
  });
}

/**
 * One row per version and platform: every file of the platform package's
 * vendor folder (executables, the sandbox helper, rg, the voice host and its
 * libraries, the manifests and licence texts), path relative to the vendor
 * folder with forward slashes, and its sha256. Taken from the tarballs whose
 * sha512 is the pin lock's (6b check, 2026-12-26); the executables' hashes are
 * also the GitHub release assets' and the sigstore digests. linux-arm64,
 * darwin and win32-arm64 have no row yet and are refused.
 */
export const CODEX_ALLOW_LIST = Object.freeze([
  codexEntry('0.174.0', 'linux-x64', 'bin/codex', [
    ['bin/codex', '3ad531ae35b6619a9a6545d8d337aefb6efe9a63c7595da813a2c1e837944c1f'],
    ['bin/codex-code-mode-host', '97fccc459ee93f9592217edeb50b203165f7a30792d817afbe5759ce159c02b1'],
    ['codex-package.json', 'f1b1648ad07a76255d2b37f43508f4b33d84f6450f9c43f5e24f3da4f4e16030'],
    ['codex-path/rg', 'a60f4ad2206cb0234c077d9789231fd8a0f9895ff2e2dbbb3d2c944dc14b2613'],
    ['codex-resources/bwrap', '512b7d47b27de10e13e86525a03d43c1a85422021b013bb15dc6384ae51f6425'],
    ['codex-resources/voice/bin/codex-voice-host', '34225f48529cfbb9ed44830e1552f81a8066abc30bfeb95f01c3944282ec1ef1'],
    ['codex-resources/voice/lib/gstreamer-1.0/libgstapp.so', '72887712d91ae8cad50ac6204509930819e4eaa7d1b91c3fed65fd377e5ba6e4'],
    ['codex-resources/voice/lib/gstreamer-1.0/libgstaudioconvert.so', '2ca13f0a06697bae6e2b6b18b339da927db7b12dd3544a836aefd314421f6516'],
    ['codex-resources/voice/lib/gstreamer-1.0/libgstaudioresample.so', 'ffe6b301e2cef3751fab86cac1fe7dd48d4cc392efe6b0aeb606bfb07f490349'],
    ['codex-resources/voice/lib/gstreamer-1.0/libgstcoreelements.so', '7c2fd0eca6dec4bdc02a6ee8afd278b34c3d235ecbe51a5a2d4bb42f5c07261e'],
    ['codex-resources/voice/lib/gstreamer-1.0/libgstopus.so', '6cde7d1e62207e51f566684e650685b2d00aacf82f511f135cd86be8eb1329fb'],
    ['codex-resources/voice/lib/gstreamer-1.0/libgstrtpmanager.so', '17e2082aac035a4d0f9c2cf20139772862bde50c49885031d48b2640130a0f0e'],
    ['codex-resources/voice/lib/gstreamer-1.0/libgstrtp.so', '978ec52409080873457719214657ecd302abab0bc0bdadaa31e3249adf9e54de'],
    ['codex-resources/voice/lib/libffi.so.8', '9343712fef5adb7f0d00b6f9c96d3b76c7eaed0ff3f96b1db665c221e68c2c7c'],
    ['codex-resources/voice/lib/libgio-2.0.so.0', '988b36d6849f7f3c1a62df42c9e928b541d43071bd840d846fa8f2f345d1db9f'],
    ['codex-resources/voice/lib/libglib-2.0.so.0', '921573dcea11a62ed7efb1e482779206b4b33a81ce5ad4fad93893c786f31f65'],
    ['codex-resources/voice/lib/libgmodule-2.0.so.0', '5fbdaedac52d9055de8c74a93f9c2dc4d4acb1d3c32da061caba41bcaba0ed7b'],
    ['codex-resources/voice/lib/libgobject-2.0.so.0', '47a49166027bd52d07f9566263a405f07ee3f74c8104b46be0e79a2d842fcd34'],
    ['codex-resources/voice/lib/libgstallocators-1.0.so.0', 'b18acc79c898aabd2f4218b8a5b5f4a644be643bc90aa04b5f4df6fce1ea01c8'],
    ['codex-resources/voice/lib/libgstapp-1.0.so.0', '1b930621d3896fc01be57967b7b59bac6f66aa71dd65d144548c73ab95ab4b52'],
    ['codex-resources/voice/lib/libgstaudio-1.0.so.0', 'aa5a3ec690dd75ad6f115009d76ad359b0548cd247fd0aec99aeab6fcb1cbf1b'],
    ['codex-resources/voice/lib/libgstbase-1.0.so.0', '2ad38fe9b6cec54c450d104ba065ed94318245f124e8d7fe2e496e3844c7ce6b'],
    ['codex-resources/voice/lib/libgstnet-1.0.so.0', 'a812a754f30e7b00e65ecb8cb11468bebca7a7d8ff48136a2de32f0eaab3c9b8'],
    ['codex-resources/voice/lib/libgstpbutils-1.0.so.0', 'e10005c713b1cc132bc2ebf24dade0db9246f505fa9216860ebd20b282c82178'],
    ['codex-resources/voice/lib/libgstreamer-1.0.so.0', 'b83a0d8b0442a63304119a5ec1b8e9d343aa06b1ed68faa6167fe57fc4a5106e'],
    ['codex-resources/voice/lib/libgstrtp-1.0.so.0', '75db39c628dffa5ab1acd5b7cab7987ffacfae68c6a4862b10ffff50484bf53f'],
    ['codex-resources/voice/lib/libgsttag-1.0.so.0', 'c10ef1c3571f0a910d1e1a7acbea0f0a08b9e6730c88e5da37a53de7893a0dba'],
    ['codex-resources/voice/lib/libgstvideo-1.0.so.0', '904eb42d41d78b88eff0cfdbcd4eb1a1af963688c9d74fca66e8faa2a399795d'],
    ['codex-resources/voice/lib/libintl.so.8', '52508cf6dadff7cc431dd76d1f36754eb4184f56a49f93442f1a48bcb240df20'],
    ['codex-resources/voice/lib/libopus.so.0', '3c4630dba9d75aa38af81fc331d3c7374933e76541bdfbe4336bd0942750f31e'],
    ['codex-resources/voice/lib/libpcre2-8.so.0', '6d589f935f093df4fbcebf01b7f8afa997378f4a4ac5fd0a76e0c5f604af64b7'],
    ['codex-resources/voice/lib/libz.so.1', '7088b2cc0f2812f6617666d851bd779925de4350a87ef0a288bbedda87e76083'],
    ['codex-resources/voice/licenses/LGPL-2.1.txt', 'ad2eec519ebd4b5df86ea84dff24ae3bfa2edea846a703b58902dd221ae375db'],
    ['codex-resources/voice/licenses/libffi.txt', '17b64dc60f3b6897a60f971e288b973f655c2edcdf08b25f3c3dd5549857881c'],
    ['codex-resources/voice/licenses/Opus.txt', '01e1167d54a096d123cf6dfbbeb19587278845c6481d2d66d545669846079551'],
    ['codex-resources/voice/licenses/PCRE2.md', '197d8a73ffee0d6b09adba2f9c677b5f5aede24edf89258a68e48248d010d811'],
    ['codex-resources/voice/licenses/proxy-libintl.txt', 'd245807f90032872d1438d741ed21e2490e1175dc8aa3afa5ddb6c8e529b58e5'],
    ['codex-resources/voice/licenses/sljit.txt', '5f216505c0f6ea3273caec89e766eef93cdeb7bbb0c429f9360116d7c938feeb'],
    ['codex-resources/voice/licenses/zlib.txt', 'e32ff4e00d9d94930537635291da39e7e612703334bf6fde8c7f1686fe8a45a2'],
    ['codex-resources/voice/manifest.json', '0930337e13816ffa35c7cf93e327da32188810951662cc88614a6a38a0131993'],
    ['codex-resources/voice/NOTICE.md', '40097a1799441051aa0b6645cdc819cceb19be73cdd265eb602aa2b15e0b1f48'],
    ['codex-resources/voice/runtime.json', '1d985a135055936c8e5fc39e527b1bc022593a2cb860323706f974095e3323b7'],
    ['codex-resources/voice/sources.json', '5613f37012effc3e28cdad52a7c88b9098aaaf7aae43f3cb7199f55ffbb15908'],
  ]),
  codexEntry('0.174.0', 'win32-x64', 'bin/codex.exe', [
    ['bin/codex-code-mode-host.exe', '6d736b787fb5c873e7357ee0ec252e1cf93fc523efb2b8668e00b03a7371d148'],
    ['bin/codex.exe', '943ad74573ce3d54e8d052600ce1a43e2aeeba8b9622743915ec4505c94409c4'],
    ['codex-package.json', 'ecf76b8d76fffdcd35ca54881335d4a83b3845e0f8734cab07f473e95b6ee05c'],
    ['codex-path/rg.exe', 'a140ac0ec5346e6aa59e13bdb09f001237632bafcede54c13b885e08efcecf64'],
    ['codex-resources/codex-command-runner.exe', 'a47c6b16299b2cb9659c233ecb24aaafb2330fbf894380672f00568f98e6299a'],
    ['codex-resources/codex-windows-sandbox-setup.exe', '5ec6df756e2c09bd03ad1d7c44283aa154aff234d8a912a650f9a5f1ac2b3e3c'],
    ['codex-resources/voice/bin/codex-voice-host.exe', '10784b97920c9d37977ccecd6157ee2c7ac2cc1f35d8ada86e6b72823ef248a6'],
    ['codex-resources/voice/bin/gio-2.0-0.dll', '2a9c592d661c2f81500da94e08f8dc6a3a40464008325e413a56041b7b8971d3'],
    ['codex-resources/voice/bin/glib-2.0-0.dll', '7e9331c41ae0f8a704b24d49986d6eebe50616bea876cb6ceb7a3eb2526ed347'],
    ['codex-resources/voice/bin/gmodule-2.0-0.dll', 'eaf3a123188bf13ea8d79be0b796a3c0fae2b1f3809bfdc82fed97899f528a3e'],
    ['codex-resources/voice/bin/gobject-2.0-0.dll', 'f442ccee0493364e6c4d019e25146fe57a804919ccdc4698d3b47ba7d1f211b0'],
    ['codex-resources/voice/bin/gstapp-1.0-0.dll', '569b3781f6ae729ea5e059ad8d63e5701691ec7c7ad8ce9e6f9dae4f5d6a6b13'],
    ['codex-resources/voice/bin/gstapp.dll', '231b71d5196ec98ba3889c171adfb4fc5ea80ad1237c233481c704ee10a04e81'],
    ['codex-resources/voice/bin/gstaudio-1.0-0.dll', '9d44becc92ee8e28e55df13c845e254c182742e16c67e4ca2f8949b7faab15f2'],
    ['codex-resources/voice/bin/gstaudioconvert.dll', '38c91e344816cb371e051fe804893e6e5c5024cb3f630647d63344f48720c237'],
    ['codex-resources/voice/bin/gstaudioresample.dll', 'dffb4dac7f0735ea77b5c22c610085ad93e06c5f8bc5e4c6743285fe9854d8cd'],
    ['codex-resources/voice/bin/gstbase-1.0-0.dll', '084cdc9635dd943b25863dd967510057e6911863b3b831732527bc4b3c395305'],
    ['codex-resources/voice/bin/gstcoreelements.dll', '9e4fa19a994e4a6ee6e521d3d8fd247df617c2d06ec2a8193fb585d7fcdcfffe'],
    ['codex-resources/voice/bin/gstnet-1.0-0.dll', 'd3346a965c8e0180f02cc5780d59dbc1775aadc2444a3e57ee542cc24733d374'],
    ['codex-resources/voice/bin/gstopus.dll', '2f5914ec43e52a11bd8849dc793bab9896b9ddcc7ac64252055e743677683ef3'],
    ['codex-resources/voice/bin/gstpbutils-1.0-0.dll', '6a3e2c41cd7be484847a2b33eefb54c2056f544e84001b62ef2a93a8f2bf069e'],
    ['codex-resources/voice/bin/gstreamer-1.0-0.dll', '474b60a39204e4c0e057a8b67e13b6809a35f7e2c77ee26d666b3862d064c6b6'],
    ['codex-resources/voice/bin/gstrtp-1.0-0.dll', 'a82eb69e5bef26f9d98a94d1612ab81ae8f1bca9e6fe00d4be9254a7e15c7d9c'],
    ['codex-resources/voice/bin/gstrtp.dll', 'e7984862a2493f5e712bbb248455f420c800313fcaa9153560e04199a2cfe982'],
    ['codex-resources/voice/bin/gstrtpmanager.dll', 'c123f258db6cc2a2d209f2e558d784cf17cc6d27952c057da7639c3386f3f022'],
    ['codex-resources/voice/bin/gsttag-1.0-0.dll', '303901106f86875d6cb5a52c08fba62eb282f671086adb3665625a498b47c80e'],
    ['codex-resources/voice/bin/gstvideo-1.0-0.dll', 'a7c4785264e52241f2b2517102012d1d686cca89e4737ca7f123438f973f9efa'],
    ['codex-resources/voice/bin/intl-8.dll', '42aaf24d6e36883937e0e5d9cd738f50d460327788eadc0cea339f5919ad6427'],
    ['codex-resources/voice/bin/libffi-8.dll', '7bba3cd324b5b164d86360561d463a393a4e7b6621602285bbf9f151cd284ae1'],
    ['codex-resources/voice/bin/opus.dll', 'dfcfe492d96863b258750921bbea1f6ff2cea68d5a281c4d4a1fb1f91f6444d8'],
    ['codex-resources/voice/bin/pcre2-8.dll', '38af9ae534490dde7a302d8338343d2ec06bca8a29952b6175e0fc41c71d9736'],
    ['codex-resources/voice/bin/vcruntime140.dll', '184146852727a9db4eea06178716bec3cdbb1015c911f6b0f915b184ad7775b2'],
    ['codex-resources/voice/bin/z.dll', 'a41a2c8973c77215b6bcb80bbccd450c687f7360fbe33f20dae048ce64c65b5a'],
    ['codex-resources/voice/licenses/LGPL-2.1.txt', 'c7ce1276717604c29c5469179a2f368eac42846557be671bb52f4e16e884b2ad'],
    ['codex-resources/voice/licenses/libffi.txt', 'e2a9b884b1c5d718efd6121457a1fbe7ece431352ca75c901260cef2e7d040e5'],
    ['codex-resources/voice/licenses/Opus.txt', 'cbd8bd07329a234413710c02b19d22c0cf78fc451882593e817130779b5455e3'],
    ['codex-resources/voice/licenses/PCRE2.md', '4195c519dcfe4a4ffedc4b8ccc5d49e4dd02efd5ece6b69a4fba5d20080902a9'],
    ['codex-resources/voice/licenses/proxy-libintl.txt', 'aa092600e3f475f0a55821fb9c529583d8e23e41bf0461254f02fcf94d3a32c2'],
    ['codex-resources/voice/licenses/sljit.txt', '37c7a090fc61388430d63fc97bf8a22ffce92d3ca2249aac572cfaf411d3070f'],
    ['codex-resources/voice/licenses/zlib.txt', '439c75ab12b340c5362b9d4b08ff05ec3a4d0eb7667a6fff49a9b16d8795c78e'],
    ['codex-resources/voice/manifest.json', '9d57b46fd7a8f40e68060cc217013c5db8bb81cae8ae4ad2e80b1c1371a8d93f'],
    ['codex-resources/voice/NOTICE.md', '473fcf8ccb68ce726111d016d133f0555adba730d057591512f3f71fb46aeb6e'],
    ['codex-resources/voice/runtime.json', '52dfd02553fcfab79be754dccc2a042712f08847fcaebe68ecca07df5d3b8a40'],
    ['codex-resources/voice/sources.json', '5613f37012effc3e28cdad52a7c88b9098aaaf7aae43f3cb7199f55ffbb15908'],
    ['codex-resources/voice/windows-crt.json', 'd16939bc85da395ded5411724fed84ffd36810b78d47c756cf094b0956bc3892'],
  ]),
]);

/** The versions on the allow-list, for messages ("supported: 0.174.0"). */
export function supportedCodexVersions(list = CODEX_ALLOW_LIST) {
  return [...new Set(list.map((entry) => entry.version))];
}

/**
 * The allow-list row for a version and platform, or null. A row with a file
 * whose hash is not a full sha256 never matches (fails closed).
 */
export function findCodexAllowEntry(version, platformKey, list = CODEX_ALLOW_LIST) {
  const row = list.find((entry) => entry.version === version && entry.platform === platformKey) || null;
  if (!row || !row.files || !Object.keys(row.files).length) return null;
  if (!Object.values(row.files).every((digest) => SHA256_PATTERN.test(String(digest || '')))) return null;
  if (!SHA256_PATTERN.test(String(row.files[row.entrypoint] || ''))) return null;
  return row;
}

/**
 * The version an `initialize` answer names. app-server has no version field:
 * `userAgent` reads `<originator>/<version> (<os> ...) ...`. '' when it names none.
 */
export function codexVersionFromUserAgent(userAgent) {
  const match = /^[^\s/]+\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\s|$)/.exec(String(userAgent || '').trim());
  return match ? match[1] : '';
}
