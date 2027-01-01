# Security notes

What protects the relay, and what it deliberately does not. This is the detail behind the [README](../README.md#security-notes); the most complete guide to remote access is [Remote access security on oar.sh](https://oar.sh/docs/remote-access/security/).

**Contents:** [Overview](#overview) · [Reporting a vulnerability](#reporting-a-vulnerability) · [Sign-in and tokens](#sign-in-and-tokens) · [Files and content](#files-and-content) · [Credentials](#credentials) · [Agents and their rights](#agents-and-their-rights) · [Local-only endpoints and the `oar` command](#local-only-endpoints-and-the-oar-command) · [Remote relays](#remote-relays) · [Browser link](#browser-link) · [Providers and keys](#providers-and-keys) · [Pipelines and secrets](#pipelines-and-secrets) · [Telegram and notifications](#telegram-and-notifications) · [Install, update and supply chain](#install-update-and-supply-chain) · [Logs, data and telemetry](#logs-data-and-telemetry) · [What agent tokens do not close](#what-agent-tokens-do-not-close)

## Overview

OAR gives you, from a browser, the reach of the user account the relay runs as. What it protects is that account behind one credential, the relay token. It is not a sandbox.

- **Whoever holds the relay token is the owner.** They can do everything you can in the web UI, and so can a browser signed in with it.
- **Agents run as the relay's user.** Agents act with the permissions of the user the relay runs as. OAR adds reach, not a sandbox: whoever holds the token can have them run commands on the host. `workspaceRootAllowList` limits the directories conversations may start in. Agent tokens keep agents off the person's routes, but an agent with a shell can still do what that user can (see [What agent tokens do not close](#what-agent-tokens-do-not-close)).
- **Paired relays get a limited scope.** A paired relay signs in with a key of its own that opens only the routes relays call each other on (see [Remote relays](#remote-relays)).
- `localhostOnly` (default `true`) keeps the relay on loopback. Beyond your LAN, use HTTPS through one of the [tunnels](remote-access.md) rather than an open port.

## Reporting a vulnerability

Report security problems privately, through GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability** ([github.com/oar-sh/oar/security/advisories/new](https://github.com/oar-sh/oar/security/advisories/new)). Please do not open a public issue, discussion or pull request for a vulnerability.

Include what you can of:

- the OAR version (`oar version`), the operating system, and how the relay is reached (localhost, LAN, a tunnel, a reverse proxy);
- which credential or position the attacker needs (none, a page on another port of the relay host, an agent's shell, a paired relay, a shared link);
- the steps to reproduce it, and what happens against what should happen;
- the impact as you see it, and any proof of concept.

Leave real tokens, keys and personal data out of the report; obviously fake values are enough.

**Supported versions:** the latest release. Fixes go into a new release; older versions get no backports. Check `oar version` against the latest release before you report.

## Sign-in and tokens

### The owner token

The relay token (the owner token, `oaro1_…`) guards the API and the Socket.IO channel. It is the person's sign-in credential: keep it in your password manager.

- **Storage.** The relay stores only its SHA-256, in `relay-secrets.json` in its data folder (owner-only, written whole through a temp file), never the token itself: not in the config, the environment, the command line or the logs. The config holds no token; keep it private all the same (the relay keeps it owner-only).
- **Showing it.** `oar setup` on a terminal shows a new token once, with a sign-in link and QR code. `oar url` prints the address without a token; `oar url --sign-in` prints a single-use sign-in link instead (see [Sign-in codes](#sign-in-codes)).
- **No terminal.** Without a terminal nothing prints a token. A relay's first start, or `oar setup` run by a script, makes one and stores only its hash, because their output goes to a log file agents can read (see [No terminal, no browser](#no-terminal-no-browser)).
- **Signing in.** A browser signs in once, with the token, with a URL carrying `?token=`, or with a sign-in code, and then holds a [browser session](#browser-sessions) in its cookie, never the token itself.
- **Password managers.** The sign-in box and the new token's dialog are forms with the relay's name as the user name and the token in a field with no `name` attribute. Their submit is always stopped. The page sends the token only to the relay's own sign-in endpoint, as an `Authorization: Bearer` header on a same-origin `POST /api/auth/session`, and never puts it into a URL (a `?token=` link is taken out of the address first), the browser's storage or a request to another site. The relay's sign-in log lines name the browser session, never the token.
- **Scripts.** A request with the token as `Authorization: Bearer` acts as the owner without a cookie and never fills the list of browsers; sessions are made at the sign-in route only.

**Replacing the token.** Replace the relay token if it is exposed: Settings → Security → "Generate new relay token" (`POST /api/auth/owner-token/rotate`, the person only), or `oar setup --new-token` in a terminal on the relay host (it asks you to type NEW and restarts the relay).

- The new token is shown once (the answer is never cached) with a pairing link. The old one stops working at once: a script or a browser from before sessions that still uses it gets 401.
- Agents and their tokens and the session workers carry on. The log says who did it (`[auth] owner token rotated by session bs_…`), never the token.
- Signed-in browsers stay signed in (their sessions do not depend on the token) unless you ask otherwise. In Settings → Security the confirm has *Also sign out every other browser*, ticked by default: the rotate call then carries `{ "signOutOthers": true }`, and after the new token is stored every other browser session is deleted, its live connection closed and its push rows removed, as with "Sign out all other browsers". Those browsers get 401 `AUTH_SIGNED_OUT`. The answer's `signedOut` counts them (0 without the flag), and the new token's dialog says so. A call with the token as `Authorization: Bearer` and no session cookie signs every browser out; with a cookie, that cookie's session is kept (as with `DELETE /api/auth/sessions`). If the sign-out fails, the rotation stands and the answer has `signOutFailed: true`. `oar setup --new-token --sign-out-browsers` deletes the sessions and their push rows in the database; a running relay drops them when it restarts for the new token.
- Paired relays that sign in with their own key keep working. Relays that still call with this relay's token (an older OAR, or one without a key yet) get 401 until re-paired: paste the new pairing link on the other relay (Settings → Relays → Add a relay, or Re-pair there); it updates the existing entry in place. The rotation answer lists only those relays.
- Settings → Security shows when the token was last used by something other than a browser page (a script, a paired relay calling with it) and from which address, never the token itself (`GET /api/auth/owner-token`, `lastNonBrowserUse`; the rotation answer gives the old token's). The relay keeps it in its database, written at most every 10 minutes.
- The new token's dialog shows that line, and per paired relay still on the old token an **Open there** link to its Settings → Relays → Add a relay (`?settings=relays&add-relay=1`). The token is never put into that address: copy the pairing link and paste it there, then clear the clipboard (clipboard history keeps it).
- While a new token is recommended and its banner was dismissed, the Security tab shows a quiet *Recommended* dot until the token is replaced. The buttons and banners are described in [the web UI](web-ui.md#security).

#### No terminal, no browser

A relay set up headless (an installer or a service started it, no terminal) has a token nobody has seen. Its first start logs "A new relay token was generated and stored as a hash; it is not written to the log. Run `oar setup --new-token` in a terminal to get one you can see." To sign in for the first time, or after losing the token with no browser still signed in, run `oar setup --new-token` in a terminal on the relay host. It asks you to type NEW, shows the new token once with a sign-in link, and restarts the relay. That is a rotation, with the consequences [above](#the-owner-token); a paired relay of an older version (remote-relay protocol 1), which calls with this relay's token, needs the new pairing link.

A `relay-secrets.json` that cannot be read as JSON is renamed to `relay-secrets.json.bad-<time>`, and the relay makes a new token as on a first start: silently (hash only) when there is no terminal.

### Browser sessions

Signing in (`POST /api/auth/session` with the token or a sign-in code) makes a session for that browser. Its cookie `copilot_auth` holds a random `oars1_…` secret, and the relay keeps only that secret's SHA-256 (the `browser_sessions` table).

- **The cookie** is `HttpOnly`, `SameSite=Lax`, host-only (never a `Domain` attribute, so other hosts of the same domain do not get it), scoped to the relay's path, and `Secure` when the relay is reached over HTTPS, behind a TLS proxy the relay trusts through [`trustProxy`](configuration.md#configuration-reference-serverconfigjson) too. Over plain http (LAN, localhost) it is not `Secure`, because a browser would drop a `Secure` cookie there.
- **Lifetime.** A session lasts 30 days from its last use and 400 days at most. The relay writes "last seen" and sends the cookie again at most every 10 minutes, and removes expired sessions at start and hourly. It keeps at most 50; a new one pushes out the one used least recently.
- **Signing out.** A session can be signed out on its own: the relay then refuses its cookie at once (401 `AUTH_SIGNED_OUT`), drops its live connection, and removes that device's push subscriptions unless another of its sessions is still signed in. A session that is pushed out by the 50 or expires goes the same way.
- **The list.** Settings → Security lists the browsers (label, created, last seen, last address) with Rename and Sign out, "Sign out all other browsers" and "Sign out this browser" (API: `GET /api/auth/sessions`, `PATCH` and `DELETE /api/auth/sessions/:id`, `DELETE /api/auth/sessions`, `DELETE /api/auth/session`).
- **Two relays on one host** (`host:3333` and `host:3334`) share one sign-in cookie, because cookies are scoped by host and not by port (see [the proof key](#the-sessions-proof-key)). They sign each other out in the same browser; the list of paired relays warns about such a relay. Reach one of them under another host name.
- **This browser on your paired relays** (Settings → Relays) links to each paired relay's sign-in and Notifications tab. It does not probe whether this browser is signed in there (a cross-site request carries no cookie of the other relay).

### The session's proof key

> **Cookies are not isolated by port.** A browser sends the relay's cookie to every port of the relay host (RFC 6265 §8.5). A dev server an agent runs there receives it whenever you open that server, from the relay host or from a phone on your LAN, and could replay it. So the cookie alone is not enough.

- **The key.** Signing in also gives the page a second secret, the session's proof key (`oark1_…`), once, in the sign-in answer and never in a cookie or a URL. The relay keeps only its SHA-256. The page keeps it in its own storage (localStorage, and IndexedDB for the service worker), which belongs to the relay's origin, port included.
- **Where it goes.** The page sends it as `X-OAR-Session-Proof` with every API request, and as `auth.proof` in the Socket.IO handshake. It adds the header only when the request's address is the relay's own origin (scheme, host and port) and a path under its `/api/`; a request to any other address, or one that names none, goes without it. The service worker sends the key to its own scope's `api/` the same way, and the page refuses an API path that would leave the origin (`//host/…`).
- **Refusals.** A request with the cookie and without the right key gets 403 `AUTH_SESSION_PROOF`, reads included, and a handshake without it is refused. Requests with an `Authorization` header (the relay token, agent tokens, a paired relay's key) need no key.
- **A lost key.** A browser whose key is gone (its site data cleared) is signed out: the relay never makes a key for a cookie alone, so that browser signs in again.
- **Pictures from other servers.** An agent can put any picture address into a reply, and a server on another port of the relay host gets the session cookie with that picture anyway. It never gets the key, so it cannot use the cookie. Such a picture has no 🖍️ in the viewer: the marker editor reads only pictures of the relay's own origin or inline ones.

**Cookie-only routes.** The one exception that goes on the cookie alone is content the relay names by id or hash and a browser loads by itself, without a way to add a header (pictures, video, a download):

- `GET /api/upload/:sha256/content`, `GET /api/generated-image/…/content` and `…/partials/:fileName`;
- `GET /api/media/:id/content`, which is tag-gated. Media ids count up, so an id alone opens nothing: every address the relay hands out for one carries a tag `t` (an HMAC of the id under a key derived from the agentKey). A missing or wrong tag gets 404 whoever asks, before the relay looks anything up. The tag never expires, so a browser may keep the picture; when the agentKey changes (a new `relay-secrets.json`), old media addresses stop working and the gallery hands out new ones.

Each of them serves file bytes, changes nothing, and is open to an agent token too (`COOKIE_ONLY_API_ROUTES` in `shared/relay-route-policy.mjs`; a test walks them). Files by path are not on that list (see [File capabilities](#file-capabilities)).

### Sign-in codes

"Sign in another device" (Settings → Security, see [the web UI](web-ui.md#security)) makes a link `…/?signin=oarc1_…` that signs one browser in, once, within 10 minutes, without the token changing hands.

- The page shows it with a Copy button, and its QR code only after a tap on **Show QR code**. The code hides again after 60 seconds, when the page goes to the background or Settings closes, when a browser signs in with a sign-in link, when the link expires, and on **Hide QR code**.
- The relay keeps the code only as a hash, in memory (a restart ends it), and at most 20 at a time. Only the person can make one (`POST /api/auth/signin-codes`). A new one revokes the previous code of the same browser, and the answer carries the link's QR code as a module matrix, so no second request carries the code.
- A wrong or used code counts toward the [lockout](#cross-site-writes-lockout-proxies-and-socketio) like a wrong token.
- **Terminal codes.** `oar url --sign-in` makes one from a terminal on the relay host. Only the `oar` command's own agent token (the `cli` one), straight over loopback in the strict sense of [local-only endpoints](#local-only-endpoints-and-the-oar-command), gets one (`POST /api/auth/signin-codes/terminal`, at most 3 in 10 minutes). The relay logs `[auth] a sign-in code was made by the oar command (terminal, single use, until …)` without the code. The command prints it as a link and QR code that sign one browser in once within 10 minutes; a new terminal code replaces the one before it, which then no longer works (the command says so). The command refuses without a terminal on stdin and stdout (`--yes` does not stand in for one), unless `--json` asks for the link as JSON (for a tray, which shows it in its own window), and always with `OAR_AGENT_TOKEN` in its environment: every agent session carries it, and a program without it runs with the trust of the user's own shell.

> **That is not a boundary.** An agent can fake a terminal, clear the variable or call the route with `oar agent-token` itself. What answers it is the [new sign-in notice](#new-sign-in-notices) every other browser gets, with its push and "via the terminal" in the list of browsers.

### New sign-in notices

Every new browser session made with the relay token, a sign-in link or a terminal code (not a renewal, and not the one-time trade of a browser from before sessions) is announced to the others before the sign-in completes:

- a notice on their open pages (Socket.IO `auth_new_signin`);
- a push notification *New browser signed in*: on by default, sent even while a device is in the foreground, to every device that holds a session other than the new one, whatever device id the new browser gives. Several within 5 minutes replace one another;
- an entry in `GET /api/auth/notices` with the browser's label, address and how it signed in ("via the relay token", "a sign-in link", "the terminal").

A sign-in that reaches the relay from its own host with forwarding headers (a reverse proxy or tunnel there, or any process that adds them) shows *this host*, with the forwarded address in brackets, never that address alone. So does its row in the list of signed-in browsers (Settings → Security, `GET /api/auth/sessions`), whenever its last request came that way.

- **Keeping.** The relay keeps 20 for 7 days. Over 20, a notice whose browser is signed out or that a browser dismissed goes first, and a terminal sign-in's notice stays while that browser is signed in (a flood of sign-in links from it cannot push it out).
- **Dismissing.** Each browser dismisses a notice for itself only, so a new session cannot hide its own sign-in from the others. A browser that signs in later (after being signed out, say) still sees the notices of the last 7 days, including the ones it had dismissed: a dismissal belongs to the browser's session, so after a new sign-in they show again. Signing browsers out takes back neither a notice nor a push already sent.
- **In the web UI** the notices are one row of the banner under the header, with **Sign it out** per browser (`DELETE /api/auth/sessions/:id`; one already gone says *already signed out*) and one **Got it** for all of them (`POST /api/auth/notices/dismiss-signins`, for that browser only); the push for one browser has a **Sign it out** action. The wording is in [the web UI](web-ui.md#security).
- **From a notification.** The service worker sends that DELETE, like an answer from a notification, to its own origin with the cookie and the session's proof key from IndexedDB (`credentials: 'include'`, no `Authorization` header, and it holds no token), so the relay sees a same-origin cookie write. A browser whose key is gone gets *Signed out, open OAR*.

### Cross-site writes, lockout, proxies and Socket.IO

- **Writes from another site.** A write with the browser cookie that comes from another site, a page on another port of the relay host or a sibling host of the same domain included (both are "same-site" to a browser), gets 403 `AUTH_CROSS_SITE`. `allowedOrigins` lists extra origins a proxy serves the relay under. This stops a page an agent serves on another port of the host from writing through your browser, which sends it the cookie (`SameSite=Lax`). It does not stop that page's server from replaying the cookie it received: such a request has neither `Sec-Fetch-Site` nor `Origin`, so it is not checked here, and the [proof key](#the-sessions-proof-key) is what refuses it. A request with an `Authorization` header is not affected. Reads (GET) are not checked here (they need the proof key), and no person-only read changes anything. The origin is compared by host and port, not by scheme.
- **Lockout.** Ten wrong tokens from one address within a minute (in a Bearer header, the cookie, the sign-in field or a Socket.IO handshake) lock that address out until the minute is over (`429` with `Retry-After`), the right token included; the sign-in page says how long to wait. The same wrong value repeated counts once, so a tab with an old cookie does not lock you out. Of a request's `copilot_auth` cookies (another relay on the same host can add a second one) only the first two are read, and each of those that matches nothing counts, so a Cookie header with many values is ten guesses like any other. Requests from the relay host itself that no proxy forwarded are never locked out.
- **Proxies.** Forwarded headers (`X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Real-IP`) count only from a proxy the relay trusts through [`trustProxy`](configuration.md#configuration-reference-serverconfigjson), by default one on loopback. The client address (rate limits, the lockout above, the shared-view presence limit, the share access log) and the host and scheme of new share links are read through it, so a direct client cannot choose them. Setup details are in [Remote access](remote-access.md#behind-a-reverse-proxy).
- **Socket.IO.** The channel accepts browser handshakes from the relay's own origin only: the host the browser addressed, `X-Forwarded-Host` included when a trusted proxy sends it. Behind a proxy that rewrites the `Host` header, list the public origin in `allowedOrigins` (see [Behind a reverse proxy](remote-access.md#behind-a-reverse-proxy)). A handshake with no `Origin` header at all (a client that is not a browser) passes this check and must then authenticate like any other. A handshake authenticates with the cookie and `auth.proof`, or with the relay token as `auth.token`, which needs no proof key; a paired relay's key is refused there.
- **`?token=` on the page only.** The `?token=` sign-in works on the page address only: the page takes it out of the address and exchanges it for a session. API, file and asset URLs accept the `Authorization` header or the cookie, not a `?token=`, and a Socket.IO handshake does not read a `token` query either. The session-worker socket does not read one either (see [Local-only endpoints](#local-only-endpoints-and-the-oar-command)).

### Browsers from before sessions

A browser signed in with an earlier version holds the token in its cookie. That cookie opens no API route any more: 403 `AUTH_COOKIE_UPGRADE`, which the page answers by trading it, not by showing the sign-in page.

- When the page starts, or when a call gets that answer, it trades the cookie at `POST /api/auth/session` for a session and its key.
- The trade is a write like any other, so it must come from the relay's own page (403 `AUTH_CROSS_SITE` otherwise), and its answer clears the old cookie and sets the session's.
- One session per old cookie and browser: tabs take turns (a Web Lock), and the relay itself answers a second trade within 10 seconds with 409 `AUTH_UPGRADE_PENDING` and makes nothing, while a later one replaces the first session.
- A tab left open from before the update runs the old page and needs one reload. Upgrade steps are in [Install](install.md#updating).

## Files and content

### File capabilities

The two routes that read any file by its path, `GET /api/drives/file` and `GET /api/files/…`, are not [cookie-only](#the-sessions-proof-key): with the cookie they need the proof key, or a file capability.

- **Getting one.** The page loads files by path natively (a picture, a video with its range requests, a download, a PDF in a new tab) with a `k` parameter in the address. It asks for them with its proof key at `POST /api/files/capability` (`{ urls }` in, the same addresses with their `k` out). That route is for a browser session only: agents read files with their own token, paired relays are refused, and the relay token gets the addresses back unchanged.
- **What it is.** A `k` is `fc1.<session id>.<expiry>.<HMAC>`: an HMAC-SHA256 under a key derived from the relay's `agentKey` (it never leaves the relay) over the browser session's id, the exact path the route is asked for (absolute and normalized, as text) and an expiry at most 10 minutes out.
- **What it opens.** That one file, range requests included, and only together with that session's own cookie, until it expires or the session is signed out or expires. Another file, another session, an altered or an expired `k` gets 403 `AUTH_FILE_CAPABILITY`, the same answer whatever the path (missing, a link, one of the [protected files](#files-no-route-serves)).
- **Order of checks.** The relay checks the `k` first, its form, expiry and session before the route runs and its HMAC before the route resolves a link, looks at the disk or lists the drives, and only then checks the real path like any other.
- The page asks for many at once, renews a link's `k` before it runs out, and asks once more when a load fails, so a long video goes on. A page on another port of the host that replays the cookie therefore reads no file by path.

### Files no route serves

Whatever the credential (the relay token, a browser session, a file capability), the file and file-preview routes refuse these with 403 `FILE_PROTECTED` (an agent token never gets that far: the file routes are the person's):

- the relay's own secrets (`relay-secrets.json`, `relay-previous.json`, and the secrets file's temporary copy during a write);
- its database (`oar.db` or `copilot.db` with their `-wal`, `-shm` and `-journal` files), and any database file, a backup being written (`*.db.partial`) included, in the data folder, the backup folder or the folders an upgrade takes an earlier database from;
- its config file (`COPILOT_WEB_RELAY_CONFIG`, or `config.json`).

These files, and any folder holding one (the data folder, the backup folder, the folder around them), cannot be read, changed, moved or deleted through OAR's file routes. The explorer's new folder, rename and delete refuse them for every credential, and the media gallery never serves one a message names.

Paths are compared after resolving symlinks, so a symlink to one of them is refused. A hard link is caught by file identity for the config, the secrets files and the live database with its `-wal` and `-shm`; a hard link placed outside these folders to a backup database or a `.partial` file is not caught. This keeps those files out of the file routes; an agent's own shell can still read them (see [What agent tokens do not close](#what-agent-tokens-do-not-close)).

### Served files and the app's page

- **Served files.** Files the relay serves (workspace and drive files, attachments) are never run as pages on its origin. HTML and XML go out as plain text, and every file carries `nosniff` and a `Content-Security-Policy` with `sandbox`. An SVG keeps its type so it can be previewed, and the sandbox denies it script and an origin should it be opened as a page. A PDF is the one exception, served without `sandbox` (browsers refuse to show a sandboxed PDF in their built-in viewer, and PDF viewers run no document script) and framable only by the relay's own origin.
- **Media gallery.** The [media gallery](web-ui.md#media) serves a file only through its index entry, so only one a message referenced. It checks its path again on every request, and does not serve a local picture or video whose first bytes are not what its name says.
- **The app's policy.** The app's own page, a shared link's reader and "Preview as shared" carry a Content-Security-Policy that lets the page load and connect to **its own origin only**: scripts, styles, fonts, pictures, requests, the live socket, the service worker and forms, plus `data:` and `blob:` pictures and `data:`/`blob:` fetches for the page's own use. It names no host, address or port (every source is `'self'`, whatever address you reached the relay at), reads no setting and needs none, so it works the same at an IP address, a single-word host name or behind HTTPS with a self-signed certificate. The page's own inline scripts still run (a stricter script policy is a later step); what it blocks is the page being made to load code from, or send data to, any other site.
- **Framing.** The same policy has `frame-ancestors 'self'` (next to `X-Frame-Options: SAMEORIGIN` on every answer), so another site cannot lay the app under a decoy and have it clicked.
- **External media.** A picture, video or sound at another site's address in an agent's reply is not loaded, because its address can carry data out. The reply shows a link to it instead (the picture's description, or the address, as the link text), which opens in a new tab only when you click it. A picture of the relay's own, a file by path, or an inline `data:` image shows as before.

### Shares and previews

Shared conversation links and preview links are public by design: anyone with the URL can read the shared transcript or reach the previewed app, without signing in. A shared link serves no full host paths unless you choose so, logs each open, and answers a plain 404 once you stop sharing or renew it, exactly like a link that never existed (see [Sharing](web-ui.md#sharing)).

A preview opens in its own tab (it is a link, not a frame), so the app's policy does not touch it. The preview proxy strips the `copilot_auth` cookie and drops an `Authorization: Bearer` header that carries a relay credential before it forwards a request to the previewed app. It forwards the rest as it came: query strings (a file capability's `k=`, a media tag's `t=`) and other headers, `X-OAR-Session-Proof` included, reach the previewed app; the relay only cuts them out of its own log. See [Preview servers](preview-servers.md).

## Credentials

Every value with an `oar…1_` prefix, file capabilities (`fc1.…`, a `k=`) and media tags (the `t=` of a media address) are cut out of the relay's log by their shape.

| Credential | Shape | Who holds it | What the relay stores | What it opens | How it ends |
|---|---|---|---|---|---|
| Owner token (relay token) | `oaro1_…` (a token of an earlier version stays valid by its hash) | You (password manager), scripts you give it to | SHA-256 in `relay-secrets.json` | Everything | [Rotation](#the-owner-token) |
| Browser session | `oars1_…` in the `copilot_auth` cookie | One browser | SHA-256 (`browser_sessions`) | The person's routes, with the proof key | Sign out, expiry, pushed out by the 50 |
| Session proof key | `oark1_…` | That browser's page storage | SHA-256 | Nothing alone; with the cookie, a person session | With its session |
| Sign-in code | `oarc1_…` in a sign-in link | Whoever gets the link | Hash, in memory | One sign-in, within 10 minutes | Use, expiry, a new code, a restart |
| Agent token (session) | `oara1_s.…` in `OAR_AGENT_TOKEN` | One session's agent | Nothing: derived from the agentKey in `relay-secrets.json` | The [agent routes](#agent-tokens), bound to that session, from the relay host only | Not one by one; survives rotation and restarts; a new agentKey voids all |
| Agent token (`cli`) | `oara1_c.…` from `oar agent-token` | Scripts and anything on the host that can run `oar` | Nothing: derived | The agent routes in any session's name, plus the [loopback extras](#local-only-endpoints-and-the-oar-command) | As above |
| Pipeline step token | `oart1_…` | A pipeline step's session whose only tool is `step_result` | Nothing: derived | `POST /api/remote-relays/tool` with `step_result` for this relay, nothing else | As above |
| MCP bridge token | `oarg2_…` | The MCP forwarder of one agy or Grok session for one server | Nothing: derived, kept in the forwarder's memory | The MCP gateway's path of that one server, for that session | 24 h; renewed at the gateway only while the session and the server allow it ([below](#the-mcp-forwarder-of-agy-and-grok)) |
| MCP bridge handoff code | 32 random bytes | That forwarder, once | In the gateway's memory; on disk an owner-only file the forwarder deletes as it reads it | One swap for an `oarg2_` token | One use, 60 seconds, a relay restart |
| Paired relay's key | `oarp1_…` | The paired relay | SHA-256 (the issuing relay) | The [peer routes](#what-a-key-opens) | **Revoke key**, re-pair, pin change, 30-day renewal |
| Browser link key | `oarb1_…` | The linked extension | SHA-256 (itself a credential, never answered) | The extension's socket only | Unlinking |
| Browser link pairing code | `oarbc1_…` | You, briefly | In memory | One pairing, within 10 minutes | Use, expiry, a new code |
| Relay pairing code | `oarrc1_…` from `oar url --pair` | You, briefly, then the other relay's Add a relay | SHA-256, in memory | The [pairing routes](#pairing-codes) for one relay it makes, at **read** | The pairing, 2 minutes after it starts, 10 minutes, 12 calls or 12 wrong values, a refusal, a new code, a relay restart |
| File capability | `fc1.<session>.<expiry>.<HMAC>` | A browser page's addresses | Nothing | One file, with that session's cookie | 10 minutes, or its session ends |
| Media tag | `t=` | Media addresses | Nothing | One media item, cookie-only | A new agentKey |
| Telegram bot token | Telegram's | The relay | **Plain text** in `relay-secrets.json` (`bots`) | The bot at Telegram | Remove the bot, or revoke it at Telegram |
| Telegram webhook secret | Random | Telegram | SHA-256 | The bot's webhook route | Removing the bot |
| Pipeline hook secret | Random, shown once | Whoever calls the hook | SHA-256 | That hook's trigger | Rotate or delete the hook |
| Pipeline secrets | Your values | The relay | **Plain text** in the database | Filled into steps as `{{secret.NAME}}` | Delete in Settings → Security → Secrets |
| Provider API keys | Vendors' | The relay | **Plain text** in the database | The vendor's API | Remove in Settings; revoke at the vendor |
| A paired relay's token (older relays) | That relay's `oaro1_…` | This relay | Plain text in the database | Everything on that relay | Replace that relay's token |
| Model bridge token, Codex tap token | 32 random bytes | A bridge worker and its Claude Code; a Codex worker and Codex | Nothing (worker memory) | The worker's loopback bridge or tap | Worker end |

The agentKey in `relay-secrets.json` is the root of the derived values: agent tokens, step tokens, file capabilities and media tags. It never leaves the relay, but [an agent that reads the file](#what-agent-tokens-do-not-close) has it.

## Agents and their rights

### Agent tokens

The relay puts an agent token (`oara1_…`) into every session's environment as `OAR_AGENT_TOKEN`, bound to that session's conversation. Agent tokens are derived from a key in `relay-secrets.json` and stored nowhere; they survive a new owner token and relay restarts. Agents no longer find the relay token anywhere (environment, command line, config, logs, transcripts).

**From the relay's own host only.** An agent token (a session's or the `cli` one) and a pipeline step token work only on requests from the relay host itself, in the sense of [what local means](#local-only-endpoints-and-the-oar-command), and with none of `X-Forwarded-For`, `Forwarded`, `X-Real-IP` or `X-Forwarded-Proto` (a same-host proxy may add only the last). Over a tunnel, through a proxy or from another machine they get 401 `AUTH_AGENT_TOKEN_REMOTE` (*Agent tokens work only from the relay's own host.*), before any route runs, and so does a wrong token of that shape (`oara1_`, `oart1_`), so the answer does not tell a valid token from a wrong one. The sign-in route (`POST /api/auth/session`) answers the same, and the Socket.IO handshake refuses both with the code `AUTH_AGENT_TOKEN_REMOTE`; from the relay's own host a valid one is refused there as no person (403 `AUTH_PERSON_REQUIRED` on the sign-in route), not counted. Each refusal from another host counts toward the lockout like a wrong token, and the relay logs `[auth] agent token refused: not from this host (<reason>)` once a minute per reason, never the token. Session workers call the relay on `127.0.0.1` at the configured port, whatever host the config names; `COPILOT_WEB_RELAY_SERVER_URL`, when set, is used as it is. Paired relays sign in with their own keys (`oarp1_`), not agent tokens, so they keep working through a tunnel; relay_tool to "this" goes through the relay's in-process loopback and is local.

**What an agent token may do:**

- read sessions, settings, usage and media, and its own conversation's worker log; refresh a session's history;
- for its own session or one it started (a session that relay_tool `create_session` opened from it): stop a turn, a queued turn, a sub-agent or a background task; archive and unarchive; compact (which opens a new session that carries the old one on); relaunch or move it to another workspace root (a `cd …` message too); switch a Claude chat's billing (without a message); rename it; set its draft (a send refused for the other billing keeps its text in the draft only there) and pins; move it into an existing group or out of one;
- change a session's mode, model, effort, auto-compact window and thinking only through relay_tool `update_session`, under the rule for agents (the composer's route, `PATCH /api/conversation/:id/preferences`, answers an agent 403 `AUTH_RELAY_TOOL_REQUIRED`);
- run turns (the worker routes); put up question and plan cards and time out its own conversation's cards;
- use relay_tool, and list and end event subscriptions and schedules (every session's, not only its own);
- its own conversation's previews;
- queue a relay restart (`{ "restart": true, "reason": "…" }`, logged with the reason and the calling session) and cancel it.

On any other session the routes of the second item answer 403 and change nothing: `AUTH_RELAY_TOOL_REQUIRED` for a rename, a workspace root, a group, archiving, stopping a turn or a queued turn and the billing, which relay_tool `update_session`, `archive`, `stop` and `send` with its `provider` argument do under the rule for agents; `AUTH_PERSON_REQUIRED` for the rest.

**Everything else is the person's** and answers 403 `AUTH_PERSON_REQUIRED`: answering or dismissing any question card (an ordinary one of another conversation too), settling a plan card, the Inbox, settings and provider logins, the file routes (files, drives, the workspace explorer, git and uploads, reads included: an agent uses its own tools for files, and these answer it "Agents use their own tools for files; these routes are the person's."), pairings, push devices, shares, deleting a session, creating, renaming and deleting groups, a restart now or a plain shutdown, updates and installs (the agent SDK install too), host suspend and its cancel, resuming after a usage limit, launching and killing session workers, and the Socket.IO channel. A route the relay does not list for agents is the person's (`shared/relay-route-policy.mjs`; a test fails on any route that is not listed). Agent routes the list above does not name include the storage-hold check, the Claude Cloud session routes, reading the host-suspend state, and the local-only image request the workers make (it spends the owner's OpenAI key; see [Local-only endpoints](#local-only-endpoints-and-the-oar-command)).

- An agent's `owner_approved` is ignored, and its mode and plan-only changes are held as for another relay's agent.
- A session's agent token acts for that session only: relay_tool refuses a call for another conversation (403 `AUTH_CONVERSATION_MISMATCH`), and an `X-OAR-Remote-Origin` header or body `origin` it sends is ignored.
- A worker reports its native session id (`POST /api/claude-native-session`) for its own conversation only (403 `AUTH_CONVERSATION_MISMATCH` otherwise).
- A project import session is read-only: its agent may read its folder and write only its own project draft (`shared/import-session-guard.mjs`).

### Starting and prompting sessions

- **Starting.** An agent token starts sessions only through relay_tool `create_session`, where whether that session may start sessions, the cap and your Allow apply (the bootstrap and a send that opens a conversation answer it 403 `AUTH_RELAY_TOOL_REQUIRED`), or by compacting a session, which carries that session on in a new one.
- **Prompting.** It prompts a session only through relay_tool `send` (relay "this" and the session's id), where the loop guard, the hop and rate limits, the ask-mode card and the model check apply, and a session does not prompt itself. A direct `POST /api/message`, and the billing route with a `message`, answer an agent token 403 `AUTH_RELAY_TOOL_REQUIRED` for every session, its own included, before anything is stored, switched or unarchived. The `cli` token gets the same, and its refusal names the switch below. The relay_tool rules are in [Agents working together](agents-together.md#agent-sessions).

### The `cli` token and host scripts

`oar agent-token` prints the `cli` agent token for scripts on the host.

> **The `cli` token is not a boundary.** Any process on the host that can run `oar agent-token`, an agent with a shell among them, gets it. Everything this section and [Local-only endpoints](#local-only-endpoints-and-the-oar-command) let the `cli` token do, such a process can do. The [list below](#what-agent-tokens-do-not-close) refers back here.

- **relay_tool in any session's name.** A script on the relay host prompts a session with relay_tool: `oar agent-token`'s token on `POST /api/remote-relays/tool` with `{ "conversationId": "<the session it acts for>", "action": "send", "args": { "relay": "this", "session": "<the target>", "text": "…" } }`. The `cli` token acts in the name of whatever `conversationId` the body gives: any session, and the relay does not check that it exists. That holds for every relay_tool action in that name, not only `send`: a session it opens with `create_session` counts as started by that conversation, so `update_session`, `stop` and `archive` then work on it; that session's own relay_tool switch is not checked (item 9 below). On this relay it works only while "Agents may start and use sessions on this relay" is on; otherwise relay "this" answers 403 `REMOTE_RELAY_LOCAL_DISABLED`.
- **Direct prompts from host scripts** (Settings → Security, off by default; only the person reads or changes it; read from the database on every send, and a missing or odd value counts as off) lets the `cli` token alone send `POST /api/message`. A session's agent token stays refused, with relay_tool off and for its own session too.
  - Such a prompt skips the loop guard, the hop and rate limits, the ask-mode card and the model check.
  - It is queued as the session stands: a model, effort, mode, provider or billing that differs from the session's, a context tier, image paths, image options or an image edit answer 409 `HOST_SCRIPT_SEND_CHANGE`, and an archived session 409 `HOST_SCRIPT_SEND_ARCHIVED`, before anything is stored. A `cd …` answers 403 as for any agent, and the draft is left as it is.
  - Prompts with uploaded attachments and `@file` references go through, and a busy session gets it as it gets any prompt of yours.
- **Telegram.** The `cli` token can `notify` through the bots of any linked session (see [Telegram](#telegram-and-notifications)).

### Safety check cards

A Claude session (Claude, Claude API and DeepSeek chats, and OpenAI and Gemini API chats over the [model bridge](#openai-and-gemini-api-over-the-model-bridge), which also run Claude Code) allows the agent's tool calls without asking, except where Claude Code itself says a person must decide. Those asks become a **Safety check** card in the session and in the Inbox, with **Allow once** and **Deny** and no reply box (see [the web UI](web-ui.md#safety-check-card)).

- **Only you answer it**, signed in to this relay. Like every question card it refuses an agent token (403 `AUTH_PERSON_REQUIRED`) and a paired relay (403 `REMOTE_RELAY_PEER_SCOPE` on its key; `AUTH_PERSON_REQUIRED` for an older relay that calls with this relay's token and names itself), so an agent cannot approve its own call.
- Unlike an ordinary card, no agent sees it among a session's questions. An agent or paired relay that watches the session's events gets only the card's fixed first line, plus the `File:` line for a sensitive file: never the command or the change.

There are two kinds:

- **Person-only asks**, such as an `rm -rf` of the working folder. The card shows Claude Code's reason and the whole command. [Safe folders](#safe-folders) let a delete inside them run without this card.
- **Sensitive files**: an edit (Write, Edit, MultiEdit, NotebookEdit) to a file Claude Code marks as sensitive, because a change there can alter how git, a shell or a tool behaves. The card shows Claude Code's reason, the file, and the whole new text of the change (each line behind `│`, hidden or reordering characters as `\u{…}`). A change too large to show (over 8000 characters) is refused without a card; the agent is told to make it in smaller edits. A shell command that Claude Code itself flags for such a file gets the same card, showing the command; any other tool shows its whole input.

The card shows in every relay mode: plan, ask, agent and autopilot.

- **Allow once** allows that one call and nothing else: it adds no rule and turns on no mode, and Claude Code's own offers (such as "accept edits for this session") are ignored, so the next such edit asks again. There is no "always allow".
- **Deny**, no answer within the question timeout (8 hours), a stopped turn, or a relay that cannot show the card all leave the file unchanged, and the agent is told not to work around it.

**Which files.** The relay keeps no list of sensitive paths of its own: the trigger is Claude Code's `safetyCheck` reason, so the list follows the Claude Agent SDK the relay pins (0.3.354 at the time of writing; see Claude Code's own documentation for its rules). As of that SDK it is:

- any path with one of these folders in it (case-insensitive): `.git`, `.vscode`, `.idea`, `.claude`, `.husky`, `.cargo`, `.devcontainer`, `.yarn`, `.mvn`, `.config/git`, or `.docker/cli-plugins`. Under `.claude`, `skills/`, `agents/`, `commands/`, `worktrees/` and a top-level `scheduled_tasks.json` are exempt, and so is the session's plan file under `~/.claude/plans` (a plan-mode plan is written without a card);
- these file names: `.gitconfig` `.gitmodules` `.bashrc` `.bash_profile` `.zshrc` `.zprofile` `.profile` `.zshenv` `.zlogin` `.zlogout` `.bash_login` `.bash_aliases` `.bash_logout` `.envrc` `.ripgreprc` `.mcp.json` `.claude.json` `.npmrc` `.yarnrc` `.yarnrc.yml` `.pnp.cjs` `.pnp.loader.mjs` `.pnpmfile.cjs` `.pnpmfile.mjs` `bunfig.toml` `.bunfig.toml` `.bazelrc` `.bazelversion` `.bazeliskrc` `.pre-commit-config.yaml` `prek.toml` `lefthook.yml` `.lefthook.yml` `lefthook.yaml` `.lefthook.yaml` `lefthook.toml` `.lefthook-local.*` `CODEOWNERS` `gradle-wrapper.properties` `maven-wrapper.properties` `.devcontainer.json` `pyrightconfig.json`;
- Claude Code's settings files, suspicious Windows paths, UNC and device paths outside trusted folders, and plugin folders.

> **Not covered: reads and shell writes.** Reading such a file, or sending one through the relay (an attachment, a drive file, a preview, relay_tool), gets no card. A command that writes such a file in a way Claude Code does not flag (through a script, an interpreter or another program) runs like any other command, and asks about folders outside the working directory are still allowed. The card is a check on the agent's edits, not a sandbox.

Copilot, Cursor, Grok, Antigravity and OpenAI Codex sessions raise no such card: in Grok, Antigravity and Codex sessions OAR's own policy answers the agent's permission requests, one call at a time (see [Providers and keys](#providers-and-keys)).

### Safe folders

**Safe folders** (Settings → Security, per relay, none by default; `safeFolders` on `GET`/`POST /api/settings/claude`). A person-only ask runs without its Safety check card when it is a delete and every path it names lies strictly below one of these folders.

- **Who.** Only you see and change the list: an agent of this relay or a paired relay reads these settings without `safeFolders`, and a change from one gets 403 with nothing of its request applied.
- **Refused folders.** A folder is refused when saved (400, with the reason) if it is not a full path (on Windows with its drive), is a network (UNC) or device path, has a `.git` segment, or is, holds or lies in a drive or filesystem root, your home folder, or the relay's data or config folder, also after its symlinks are resolved.
- A folder that does not exist (any more) when the agent asks allows nothing, and a removed one stops counting at the session's next turn.

What counts as a delete is narrow on purpose; anything else keeps the card:

- **Bash:** one plain command, `rm` or `rmdir` (also as `/bin/…` or `/usr/bin/…`), with flags only from `-r -R -f -d -v` (alone or together, as in `-rf`), `--recursive --force --dir`, and `--` to end them. No second command (`;`, `&&`, `||`, a pipe), redirect, `$`, backquote, backslash, unquoted glob or brace, and no `~`. `git clean`, `find -delete` and `cmd /c` are not covered.
- **PowerShell:** `Remove-Item`, `del` or `ri` (and also `rm`, `rd` or `rmdir` on Windows) with exactly one path, positional (PowerShell binds it to `-Path`) or after `-Path` or `-LiteralPath`, before, between or after the switches, and only `-Recurse` and `-Force`, each written in full. A second path, in any combination, or a quoted word starting with `-` keeps the card. No `;` `|` `$` backtick `@` `&` `#` `,`, brackets, braces, redirects or non-ASCII characters anywhere, and no `*` `?` `[` `]` in a positional or `-Path` path (`-LiteralPath` may hold `[ ]`).
- **Paths.** Every path must be absolute: a relative one depends on the shell's working folder, which the relay cannot see. It may hold no `.` or `..` segment and no `.git` segment (any case, also with Windows' dropped trailing dots), and must lie strictly below a safe folder both as written and after its symlinks and junctions are resolved (`fs.realpathSync.native`; on Windows compared without case): never the safe folder itself, a root, your home folder or a folder that holds it, or the relay's data or config folder or anything in or above them. UNC and device paths (`\\server\…`, `\\?\…`, `\\.\…`) are refused; a WSL path such as `/mnt/c/…` is a plain Linux path and is never mapped to a Windows one.

> **Junctions.** The check covers the paths the command names, not what lies inside them. A junction or symlink inside the tree can lead out of the safe folder: Microsoft's documentation of `Remove-Item` does not say whether `-Recurse` follows one, and Windows PowerShell 5.1 has been reported to delete what a junction in the tree points to, outside the safe folder. Keep a folder that holds junctions (for example a linked `node_modules`) out of your safe folders, or remove its junctions first.

Sensitive-file cards, every other person-only ask, and Claude Code's own hard refusals (for example its refusal to remove a folder right under a drive root) are untouched: a safe folder never routes around them. A delete allowed this way is logged in the session worker's log with the folder's label. Only sessions that run Claude Code have this card and so this setting.

### Tool selection

A session's tool selection (🧰 Tools) is a selection, not a sandbox. With relay_tool or preview off, the relay refuses that session's agent token on `POST /api/remote-relays/tool` and on `/api/previews` (403 `TOOL_DISABLED`, read from the database on every call). What it does not stop is item 9 of [the list below](#what-agent-tokens-do-not-close); per-provider limits are in [Tool selection per provider](providers.md#tool-selection-per-provider).

## Local-only endpoints and the `oar` command

A few endpoints answer only requests from the relay host itself that no proxy forwarded. "From the host itself" means a loopback peer, no tunnel marker header (`cf-ray` or one in `tunnelMarkerHeaders`) and no `X-Forwarded-For`, `Forwarded` or `X-Real-IP`. A forwarder that adds none of these (an SSH reverse tunnel or a bare TCP proxy) looks local; the token is then the boundary. The same test decides where [agent and step tokens](#agent-tokens) work: through such a forwarder they are accepted as if sent on the host, anywhere else they are refused.

- **The session-worker socket.** Its token goes in the upgrade's `Authorization` header only, never the browser cookie and never a `?token=` in the URL. The owner-token `?token=` that workers from before 0.9.27 sent was removed in 0.9.54: such a socket is refused (401) and logged as a warning without the value, and the value is cut out of the URL before anything logs it. Restarting the worker moves it to its agent token.
- **The image-operation run**, and **the OpenAI image request** the workers make when image continuity is off (`POST /api/openai/images/generate`). An agent token may call it, and it spends the owner's OpenAI key.
- **Restart and stop.** Restart, cancel restart and empty queue need only the token; an agent token gets only a queued restart and its cancel, and its refusal names that call (`POST /api/relay/shutdown` with `{ "restart": true, "reason": "…" }`).
- **The `cli` token's extras.** The `oar` command's own agent token may also stop the relay and restart it without waiting, when its call comes straight over loopback, so `oar stop`, `oar stop --now`, `oar restart --now` and `oar uninstall` work on a relay without a service. The relay logs each as `[auth] cli stop/restart-now: <reason>`. "Straight over loopback" is strict here: a request with any of `X-Forwarded-For`, `Forwarded`, `X-Real-IP` or `X-Forwarded-Proto` is refused even from 127.0.0.1 (401 `AUTH_AGENT_TOKEN_REMOTE`, as for every agent token, see [from the relay's own host only](#agent-tokens)), because a relay behind a reverse proxy on the same host sees every public request come from loopback. The same token, in the same strict sense, is the only one that gets a [terminal sign-in code](#sign-in-codes).
- **Questions.** On a terminal `oar stop --now`, `oar restart --now` and `oar uninstall` ask y/N first; without a terminal they need `--yes` and are refused without it.

> **That is not a boundary.** A process of the relay's user can end the relay anyway (it can kill the process), and an agent can get the `cli` token itself (`oar agent-token`) or run `oar stop --now --yes`; the question and `--yes` only guard against a slip.

## Remote relays

### Pairing and keys

Paired relays sign in with keys of their own (remote-relay protocol 2, see [Agents working together](agents-together.md#remote-relays); across a tunnel or proxy, see [Remote access](remote-access.md#pairing-relays-across-a-tunnel-or-proxy)).

- **Pairing** uses the other relay's token from its link once, to exchange keys. Each key is delivered only to the address the receiving relay has stored and checked back there before it is kept.
- **The token.** With a relay that has keys, the token is held in memory only while the add runs and is never written to the database once the key works. Only when the add ends without a working key (the other relay runs an older OAR, or the key exchange failed) is it stored, and dropped later once a key works. A token stored and dropped like that, or kept for an older relay that was later keyed, can stay readable in the database's free pages and its write-ahead file (`oar.db-wal`) until SQLite reuses them: whoever can read the data folder may find it. Replace that relay's token if that matters to you.
- **One-way pairing** (**Also add this relay there** off) is the same with one key. The relay that adds the other uses the token from the link for the add alone, in memory, and asks for a key of its own (`POST /api/remote-relays/peer-key/inbound`, the person's call: an agent token or a paired relay's key gets 403). The other relay lists it as inbound only (no address: it never calls it), hands the key back in the answer, and keeps only its hash. The adding relay checks the key at that relay's address and stores only the key, never the token. If any step fails, nothing is stored. **Remove** on the inbound-only row revokes the key at once; adding one way again replaces it. The key opens what any paired relay's key opens, no more, and survives that relay's token being replaced.
- Wrong keys count toward the lockout like wrong tokens; a key on the Socket.IO handshake is refused.

### Pairing codes

`oar url --pair` pairs another relay without handing it this relay's token: it prints this relay's address with a relay pairing code, `…?token=oarrc1_…`, for **Add a relay** on the other relay.

- **Who makes one.** Only the `oar` command's own agent token, straight over loopback (`POST /api/remote-relays/pair-codes/terminal`, at most 3 in 10 minutes; the person and a browser are refused). The address is the public URL set in Settings → Relays, else the tunnel's; never one taken from a request's headers, and without either no code is made. The relay logs `[remote-relays] a pairing code was made by the oar command (single use, until …)` without the code.
- **What it opens.** The identity probe, `POST /api/remote-relays/pair` and the key routes (`peer-key`, `peer-key/request`, `peer-key/inbound`), nothing else (403), and never the Socket.IO handshake. It only creates: a relay already listed here in any way is refused (409 `pair-code-relay-listed`), and the code ends. From its first pairing call it is bound to the one entry it made, and works for that relay alone.
- **Its life.** One code at a time, kept as a hash in memory: a new one replaces the open one, and a restart voids it. It ends when the key this relay issues is answered, 2 minutes after it was bound, at 10 minutes, after 12 calls, after 12 wrong values while it is open, and on any refusal. An entry it made that never got a key is removed when it ends.
- **Read access.** The entry a code makes starts at **read**; the log line (and a push to the devices that get new sign-in notices) names it, and you raise it on its row in Settings → Relays. The other relay must run OAR 0.9.27 or later; an older one is told to update or to pair by hand with the relay token.
- **Wrong values** count on a limiter of their own, per client address, and never toward the [lockout](#cross-site-writes-lockout-proxies-and-socketio) of your sign-in. A code burned by wrong values gives its mint back, so `oar url --pair` can always make another. Pasted into sign-in, a pairing code is told apart ("This is a pairing code…"), neither counted nor spent.

> **That is not a boundary either.** As with terminal sign-in codes, a process of yours can make a code with `oar agent-token`. What answers it is the read level, the log line and the push. Anyone who has the printed link can pair a relay with this one until it ends; an OAR older than this one that is handed the link may keep it in its log, and the code's short life is what limits that.

### What a key opens

A key opens only the routes relays call each other on (`REMOTE_RELAY_PEER_ROUTES` in `shared/remote-relay-contract.mjs`):

- reading the relay's identity, status, models, usage and each provider's settings (no settings changes);
- the conversation routes a remote agent uses (list and read, send, cancel a turn, archive, change a session's settings), questions, event subscriptions and remote asks;
- key exchange and renewal;
- the remote project routes, among them slice updates, the project import and the owner's writes through the paired relay's project page;
- calling a pipeline, a pipeline's script and a linked browser on this relay (`/api/remote-pipelines/call`, `/api/remote-pipeline-script/call`, `/api/remote-browser/call`), each under its own setting and grant;
- **files of a pipeline run**, with **full** permission only: `POST /api/remote-pipelines/file-stat` and `GET /api/remote-pipelines/file-content` serve a file only for a run that relay works on, from the run's registered files or from inside that relay's peer-run folders and its steps' working folders here. Symlinks are never followed, and every not-found answer is the same 404.

A key never opens other files, pairing, a session's billing, or answering any card or ask through its own route (403 `REMOTE_RELAY_PEER_SCOPE`). It never counts as you, so its `owner_approved` is ignored and it cannot move a session to another folder.

**Answers from a paired relay's Inbox.** The person's answers from a paired relay's Inbox come in on `POST /api/relay-asks/remote/answer` and `/api/relay-asks/remote/dismiss` alone, checked against this relay's permission for that relay by the card's kind: **prompt** for asks, questions, plan cards and project moves, **full** set by this relay's owner for approval cards and Claude Cloud permissions. An agent's call there is refused, and a Safety check is never answered there.

### Origins and pinning

- **A remote origin is the relay that signed in.** The relay part of a prompt's provenance comes from the registry entry the key names. A key claiming another relay gets 403 `REMOTE_RELAY_ORIGIN_MISMATCH`, and the relay token or a browser claiming a relay that has a key gets 403 `REMOTE_RELAY_PEER_KEY_REQUIRED` (an agent token's claim is ignored, not refused, and counts against no relay). Both are logged (one line per relay, code and route a minute, never the key), counted per relay since start and raise one Inbox notice per relay. Every other claim (an older relay on this relay's token) is stored unverified and opens nothing: no contact, no hop allowance, no creator send-back, no push suppression, no asks or watches; there is no grace period. Rows from before 0.9.27 read as unverified.
- **Pinning.** Once a relay was keyed (or this relay holds a key from it), its address and relay id are pinned. A change, or another relay answering at its address, revokes its keys, bumps its key epoch (earlier prompts lose their weight), stops sending anything this relay holds for it (the key it gave this relay, or a token: a key goes only to the address it was keyed at) and holds new keys until you confirm in Settings → Relays. Keys renew every 30 days; a rotation's new key carries a proof under the current one.

### What stays open

- The relay token is still the owner's and opens everything. A relay of an older OAR keeps calling with it (unverified), and so does a relay that adds one older than 0.9.27 one way (no inbound-only key there, so it keeps that relay's token; Re-pair, or the pairing link with **Also add this relay there**, switches it to keys once that relay is updated), and so can anyone who has it.
- An inbound-only key names the relay that asked for it as that relay described itself: nothing was checked at an address of its own, so its row says **Inbound only**, and when you add that relay later its inbound-only key is revoked and keys are exchanged the usual way.
- Replacing the token voids every token handed out at pairing and leaves keyed relays working.
- A token entered for a paired relay is stored like the [API keys](#providers-and-keys) and never sent to browsers or agents.
- A paired relay's cards are answered from this relay's Inbox only through the two routes above on that relay, when that relay allows it: **prompt** or **full** by the card's kind, and a Safety check never.
- Request signatures (a key that never travels) are a possible later hardening.

### Answering a paired relay's question in a popup

A paired relay that says `capabilities.answerLink` gets option buttons in this relay's Inbox.

- A button opens `<that relay>/?answer=<id>&option=<n>` with `window.open(…, 'noopener,noreferrer')`. The address is built from the stored entry's origin, the id must match `^[A-Za-z0-9._:-]{1,160}$` and the option be an integer.
- The link changes nothing: that relay's page fetches the question, shows its own card and options, preselects option n when it exists, and posts only after **Confirm**, a same-origin request from its own page under its own sign-in (a cross-site POST is refused as before).
- Confirm opens only after the page was visible and focused for 800 ms and a pointer or key event happened in it, so a double click on another page cannot land on it.
- Both calls carry that relay's session key. A browser with its cookie but without the key is signed out there, so the popup shows the sign-in box first (*Sign in to <relay> to answer*) and the question after it.
- There is no return address: after the answer the window closes, or says so. On an iPhone or iPad, a home-screen app opens the popup in Safari, whose sign-in is separate: sign in there once.

## Browser link

Details of linking and use are in [Browser link](browser-link.md).

- **Keys.** A linked browser extension holds a key of its own, `oarb1_…`, which it gets once for a pairing code, `oarbc1_…`. The code lives in the relay's memory only, works once, for 10 minutes, and a new one replaces the last. Of the key the relay stores only its SHA-256, and that hash is a credential itself: the socket's handshake proves knowledge of it (an HMAC over a fresh nonce each way), so it is never logged, exported or answered by any route. The key opens the extension's socket and nothing else: no API route takes it.
- **Local only.** Pairing and the extension's socket answer only requests from the relay host itself that no proxy or tunnel forwarded, never through the tunnels, and only from the extension's own `Origin` (`chrome-extension://<id>`), which the socket pins to a linked extension id.
- **Lockout.** Wrong codes and wrong proofs count toward a lockout of their own (ten a minute), not the relay token's. Because all its traffic is local, that lockout is one count for the whole relay, not per address.
- **Agents.** Agents reach a browser only with the owner's setting on and your Allow on a card, see only the tabs you share in the extension, and act on a page (run code, navigate) only in a tab you shared in debug mode; a paired relay's agents only when you let that relay use your linked browsers.
- **Audit.** The relay logs one audit line per call, refusals included (op, tab, link, a short conversation id, the calling relay and the answer's code), never its arguments or result. Each field keeps only letters, digits, `_`, `.`, `:` and `-`, so nothing a paired relay or the extension sends can start a line of its own.

## Providers and keys

API keys you enter are stored in the relay database on the host, in plain text, and never sent to browsers. Saving or changing a key, a base URL or a provider login is the person's (`POST /api/settings/<provider>` is person-only); agents and paired relays may read each provider's settings without the key.

| Provider | Credential | Kept where | Reaches | Agent's commands can read it |
|---|---|---|---|---|
| GitHub Copilot | Your GitHub sign-in | The host's Copilot and `gh` login; the relay reads `GH_TOKEN`, `GITHUB_TOKEN` or `gh auth token` for usage reads | GitHub | As with any CLI login of the relay's user |
| OpenAI (BYOK, Image) | `openai_api_key` | Database | The Copilot worker as `COPILOT_PROVIDER_API_KEY`; the relay for image calls | Yes, in OpenAI (BYOK) sessions |
| OpenAI API (Claude Code engine) (`openai-api`; new chats only with `openai_bridge_chats` on) | `openai_api_key` (the same key) | Database | The bridge worker only | No; the bridge token, yes ([below](#openai-and-gemini-api-over-the-model-bridge)) |
| OpenAI (Codex, `openai-codex`) | `openai_api_key` (the same key) | Database | The Codex worker's loopback tap only | Not from the environment ([below](#openai-codex)) |
| Gemini API | `gemini_api_key` | Database | The bridge worker only | No; the bridge token, yes |
| Antigravity | Your Google sign-in, made by agy | agy's private home in the data folder | Google, by agy | Not through `~`; by its full path, yes ([below](#antigravity-agy)) |
| Claude | Your Claude login | The Claude CLI's own state on the host | Anthropic | As with any CLI login of the relay's user |
| Claude API | Claude API key | Database | Claude Code of a Claude API chat | Yes |
| Claude Cloud | Your Claude login | Read from the Claude CLI, held in memory | `api.anthropic.com` only | Not applicable (cloud sandbox) |
| DeepSeek | DeepSeek key | Database | DeepSeek's Claude Code | Yes |
| Cursor | Cursor key | Database | The Cursor worker as `CURSOR_API_KEY` | Yes |
| Grok | `grok login`, or an xAI key from Settings (`grok_api_key`) | The CLI's state, or the database | The Grok worker as `XAI_API_KEY` | Yes |

A key in the relay's own environment (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`) reaches no worker, and each worker gets only its own provider's secret.

### Redaction

The relay replaces the exact text of every saved provider key, and of the provider variables in the worker's environment (`GH_TOKEN` and `GITHUB_TOKEN` among them), with `[redacted]` in everything a session worker posts (replies, thoughts, tool activity, sub-agent text, questions, task output), in JSON property names as well as values, before it stores, shows or logs it. The workers do the same in their own logs.

- Where a text was cut, the first 8 or more characters of the key go too: at the text's end (a streamed text goes out before the key is complete) or before an ellipsis anywhere in it (a tool line the worker clipped). So do the last 8 or more characters at the very start of a text (a task-output snapshot, the output's last 8 KiB, that begins halfway through the key).
- A key changed or removed in Settings stays redacted until the relay restarts: the relay reads the saved keys when it starts and remembers each one saved after that, up to 16.
- Task output the relay reads from a task's file is scrubbed by shape only (`sk-` keys and other long tokens), not by the saved key's exact text, so a key's end without its `sk-` can pass there.
- OpenAI error texts are scrubbed of key shapes, and a refused key is never quoted back in an error.

> **Hygiene, not a boundary.** Redaction is hygiene for what the relay stores and shows. Where a key sits in the agent's environment, the agent's own commands can read it, as with any key a CLI holds; an agent can change the text before it prints it, call the relay's local API without the worker header, or read the relay's database.

### Claude API and DeepSeek

- **Where keys go.** The DeepSeek key is sent only to the DeepSeek base URL configured for it (`https://api.deepseek.com` unless you change it; another `http:` address is refused unless it is on the same machine). The Claude API key is sent only to `https://api.anthropic.com`, by the relay for the key's model list and by the Claude Code of a Claude API chat. (OAR's own tests point both at a fake API on the same machine with `OAR_ANTHROPIC_API_BASE_URL` in the relay's environment; that setting accepts a loopback address and nothing else.)
- **DeepSeek privacy.** A DeepSeek chat sends what its agent reads and writes to DeepSeek (prompts, files it opens, command output), like any hosted model. The Claude Code that runs it keeps its state in a folder of the relay's own, without your Claude login, and the relay switches off Claude Code's own traffic to Anthropic (see [DeepSeek](providers.md#deepseek)). The DeepSeek key is in the environment of DeepSeek's Claude Code.
- **The Claude API key** reaches the Claude Code of a Claude API chat in its environment and in the settings the relay hands it on its standard input, never on its command line, which other users of the host can read. That Claude Code starts without any `ANTHROPIC_*` variable, Claude login token, provider switch (Bedrock, Vertex, Foundry) or `OAR_*` variable of the worker's; it gets the saved key and Anthropic's address, and nothing else of that kind. It is redacted from the moment it is saved.
- **Credential pinning.** A Claude API chat keeps the host's Claude Code state folder, where your Claude login also lives. The relay pins the key above any credential in that folder's or the chat folder's settings, and when Claude Code's start report names another source for its key, the relay stops the turn at once. Claude Code does not wait for that check: it sends its first model request some 50 to 90 ms after the report, so one model request may already have gone out on the other credential (for example your Claude login) before the stop lands. The check limits a wrong credential to that model request; it does not prevent it. (Claude Code's other calls to Anthropic are not model requests and use no tokens.) The same check runs the other way in a chat on your subscription: a turn that comes up on an API key from a settings file, an `apiKeyHelper` or a Console login stops at the same point, after at most one model request on that key.
- **Hooks off.** In a chat on an API key the relay holds (DeepSeek, Claude API, and the model bridge's OpenAI and Gemini API), Claude Code starts with all hooks off: neither your own (`~/.claude`) nor the chat folder's (`.claude/settings.json`, `settings.local.json`) nor a plugin's run, and no status line command does. They would run as the relay's user with the key (or the bridge token) in their environment, a folder's `SessionStart` hook even before the relay has pinned the endpoint and key. This holds from the first moment, and a settings file's `disableAllHooks: false` can't turn them back on, because the setting is on Claude Code's command line (`scripts/claude-cli-hooks-proof.mjs` shows it on the bundled Claude Code). Hooks in managed settings, the host administrator's, still run. Chats on your Claude login keep their hooks and status line.

### OpenAI and Gemini API over the model bridge

**OpenAI API (Claude Code engine)** chats (`openai-api`: Claude Code on OpenAI's models) and **Gemini API** chats run Claude Code against a small bridge inside the session's worker, which talks to the vendor with your key. New OpenAI API chats run on [Codex](#openai-codex), New Chat's **OpenAI API** entry. A new bridge chat needs the Features flag `openai_bridge_chats`, which is off by default (`OPENAI_BRIDGE_CHATS_OFF` otherwise); existing bridge chats keep working.

- **Keys.** The OpenAI key is `openai_api_key`, the same key the OpenAI (BYOK) and image chats use. The Gemini key is `gemini_api_key`. The settings routes take a key only from you (`POST /api/settings/openai-api`, `POST /api/settings/gemini` and their key tests are person-only).
- **Base URLs.** A base URL may be any `https:` address, or `http:` on `127.0.0.1`, `localhost` or `[::1]` only; an address carrying a user name or password is refused. Unlike Claude API, the host is not fixed: the key goes to whatever HTTPS host you set (`https://api.openai.com/v1` and `https://generativelanguage.googleapis.com` unless you change them).
- **No redirects.** The key's model list and test follow no HTTP redirect, and neither does a Gemini API chat, because a redirect would carry the key's header to another address; the error for a refused redirect names only its status. If your base URL redirects, set the address it redirects to.
- **The key stays in the worker.** The relay hands the key to the worker as `MODEL_BRIDGE_API_KEY` (under tmux through an owner-only file that is removed once read). The worker takes it out of its environment before anything spawns, and drops every `OPENAI_*`, `GEMINI_*` and `GOOGLE_*` variable. It redacts the key and the bridge token in its log and in errors.
- **The bridge** listens on 127.0.0.1 on a random port, accepts only its own loopback `Host`, and needs a random per-worker token (32 bytes). Claude Code gets only the bridge's address and that token (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`), its own state folder in the data folder, Claude Code's non-essential traffic switched off, and [hooks off](#claude-api-and-deepseek).

> **The bridge token reaches the agent's shell.** The vendor key never reaches Claude Code or the agent's commands, but the bridge token does. A command the agent runs can call the bridge, and spend on your OpenAI or Gemini key, for as long as the worker runs, without seeing the key. A process of the relay's user can also read the worker's own memory or environment, and the database holds the key.

### OpenAI Codex

**OpenAI API** chats run on OpenAI's Codex engine (provider `openai-codex`), New Chat's **OpenAI API** entry. You switch it on (`openai_codex_enabled`), and install Codex, in Settings → OpenAI API; changing that setting (`POST /api/settings/openai-codex`) is person-only, and agents may read it, never the key.

- **The binary.** OAR runs only the `@openai/codex` build it pins (an exact version, installed by the [agent SDK store](#install-update-and-supply-chain)), never a `codex` from PATH or your own install, and has no override for it. Before every start it checks that the build's folder holds exactly the pinned files (none missing, none extra, no links), that every file is owned by the relay's user or root and writable by nobody else, and every file's SHA-256; after start it checks the version Codex reports. Only Linux x64 and Windows x64 builds are listed. Codex runs with `--strict-config` and refuses to start when a managed or system Codex configuration is present.
- **Its home.** Each chat gets its own `CODEX_HOME` in the data folder (owner-only), with a configuration OAR writes whole before each start. It holds no sign-in (`auth.json`) and no history. Codex's analytics, feedback, telemetry export, update check, plugins, hooks, memories and its own approval reviewer are off. OAR's MCP server is its only MCP server, passed per thread and never written to a file.
- **HOME stays yours.** Codex reads its own state only from `CODEX_HOME`, but the agent's commands run with the relay user's real `HOME`, so they see your git configuration and SSH agent as in a Claude session.
- **The key.** Codex uses the `openai_api_key` of the OpenAI provider. Its only model provider is a loopback tap in the worker: 127.0.0.1, a random port, its own `Host` only, a random 32-byte token compared in constant time, and only the Responses and model-list routes. The tap puts the real key on each request; Codex never holds it. The token goes to Codex in the thread's start configuration, which Codex keeps in memory. Codex's environment is built from an allow-list (no `OPENAI_*`, `CODEX_*`, `OAR_*` or `ANTHROPIC_*` variable, no `OAR_AGENT_TOKEN`), and the agent's commands get even less: Codex's shell environment drops everything named like a key, token or secret. Before each call the tap asks the relay for the OpenAI monthly spend cap and the month's booked cost (a read-only route; only the person can set the cap), adds what it has metered but not booked yet, and answers OpenAI's own 429 at or over the cap; if it cannot read them, it refuses the call. The Claude Code engine bridge runs the same check.
- **Approvals.** OAR answers Codex's approval requests itself, one call at a time (`accept` or `decline`), never "for the session", never an exec-policy or network amendment, and no MCP approval that lasts. There is no Safety check card. In ask, agent and autopilot modes Codex runs with full access (`danger-full-access`); it asks about the programs OAR's rules file names, and OAR accepts each of those once. With the session's shell or edit tool off it asks about every command and change, and OAR declines what is off. Only OAR's own MCP tools are accepted.
- **Plan mode.** Plan turns run in Codex's read-only sandbox without network (approval policy `on-request` once Codex's sandbox self-test has passed on Linux, `untrusted` otherwise: see below), edits are always declined, and OAR accepts only commands on its own read-only allow-list (one simple command from a list of reading programs, each with an allow-list of flags; no operators, expansions or globs). OAR writes an execpolicy rules file into the chat's `CODEX_HOME` (`rules/oar.rules`, never `~/.codex`) that makes Codex ask OAR about every program on that list, git's own `git-<name>` programs (`git-diff`, `git-log`, `git-show`, `git-blame` and the rest) as their subcommands, the shells and common wrappers and interpreters; it holds no `allow` and no `forbidden` rule. A command OAR accepts still runs inside the sandbox, so both layers hold. The session's folder is marked an untrusted project, so a repository's own `.codex/` config and rules never load.
- **Git in plan mode.** `git diff`, `log` and `show` must carry `--no-ext-diff --no-textconv` (`blame` `--no-textconv`), and Codex is told these forms in its instructions. Every command Codex runs, in every mode, has git's `core.fsmonitor`, `diff.external` and `log.showSignature` switched off and `core.pager` set to `cat` in its environment. Before it accepts a git read of the working tree, OAR checks, as itself and with fsmonitor, hooks and external diff off, whether the repository defines a clean or process filter its tracked files use; then only reads from objects are accepted.

> **The sandbox is never the only boundary for a command OAR accepts.** A program neither OAR's list nor its rules file names may run without asking OAR, and only inside the read-only, no-network sandbox. Where no working OS sandbox is proven, plan mode fails closed: **on Windows, and on Linux while Codex's sandbox self-test has failed or has not passed yet, a plan turn runs with approval policy `untrusted`, so Codex asks about every command except the few reads it counts as safe itself, and OAR declines every command it asks about.** This is plan mode's own setting, not a lock on the chat: ask, agent and autopilot keep their settings on such a host, so a person who picks one of them still gets it.

### Antigravity (agy)

**Antigravity (Google AI plan)** chats run Google's `agy` CLI over ACP, on your Google AI plan.

- **The binary.** OAR runs agy only from the path set in Settings (and then only that path), or else from its usual install folder and then PATH, resolved to the real file. It never runs an unverified binary, not even to ask its version. The binary must be an exact version on OAR's allow-list (no ranges, no "latest") with a matching SHA-256 for its platform (Linux x64 and Windows x64 only), be owned by the relay's user or root (on Windows the user, SYSTEM, Administrators or TrustedInstaller) and writable by nobody else, folder included. After start, the version agy reports and its protocol version must match. A read-only pinned copy in the data folder can be turned on.
- **Hard limits.** OAR builds agy's command line itself and passes no caller arguments through. Every chat, sign-in and sign-in check runs with `--disable-telemetry`, and agy's auto-update is switched off in its environment. OAR never passes `--remote-control`, `--remote-agent`, `--cloud_code_endpoint`, `--use_stubby_auth`, `--ide-mcp-port`, `--dangerously-skip-permissions` or `--sandbox`, and never runs the `remote-control` or `update` subcommands. Models that need telemetry are not offered.
- **The quota check sends Google telemetry.** `agy usage` has no telemetry switch, so OAR refuses it, with one exception: **Check quota now** on the Antigravity usage card runs exactly `agy usage --json` once, on your click. Nothing polls it and no timer, refresh or turn starts it. A click while a check runs joins that check instead of starting another. Its route (`POST /api/gemini-plan/usage/check`) is person-only, and its arguments pass the same gate, which lets `usage` through only as that exact command marked as the quota check, and checks it again at spawn. That one call sends Google's telemetry; the button's tooltip says so. OAR reads only its output. See [Antigravity (Google AI plan)](providers.md#antigravity-google-ai-plan).
- **Environment.** agy's environment is built from an allow-list, never a copy of the relay's: no API-key mode, application default credentials, gateway or base-URL override can reach it, and no `GEMINI_*`, `GOOGLE_*`, `AGY_*`, `CLOUDSDK_*` or `OAR_*` variable, `OAR_AGENT_TOKEN` included. Your proxy and CA settings pass through, and so do the variables agy needs for the desktop keyring.
- **Its home and your HOME.** agy keeps its state (its sign-in, configuration and conversations) in a private folder, `<data folder>/gemini-plan/home/` (owner-only; an owner-only ACL on Windows), passed to chats, sign-in and sign-in checks as `--gemini-dir`. The quota check has no such flag: it runs without `--gemini-dir`, with HOME (on Windows the profile folders too) set to that private folder, and runs no agent tools. OAR never reads, lists or copies anything in the folder. **agy keeps your real HOME**, so the agent's commands see your own `~`, and `~/…` does not lead into agy's folder. The folder is owner-only against other users, not against the agent: agy's tools run as the relay's user without a sandbox, so a command that names the folder's full path can read agy's sign-in.
- **Sign-in.** You sign in from Settings: OAR runs agy's own login, offers only an `https://accounts.google.com/…` link, writes the code you paste to agy once and never logs it, and scrubs Google's code and token shapes from everything it shows. Sign-out is agy's own logout; OAR deletes nothing in agy's folder itself. The sign-in, sign-out, status check and settings routes are person-only.
- **Permissions.** agy runs its own tools; OAR offers it no file system and no terminal of its own. OAR's policy answers agy's permission requests one call at a time and never with an "always" option, and there is no Safety check card. It declines unknown kinds, MCP tools other than OAR's own, and tools the session has switched off. In plan mode it declines shell and edit kinds and switches agy to its own plan mode. Only the tools agy reports through its permission requests can be gated, and plan mode relies on agy's own labels for them.

### Claude Cloud

Claude Cloud, when you switch it on, reads the Claude CLI's login and uses it against Anthropic API endpoints that are not a documented public API. The token is only read and held in memory, and goes to `api.anthropic.com` only (see [Claude Cloud](providers.md#claude-cloud)). A cloud agent works in Anthropic's sandbox, not on your host.

### OAR's MCP server

OAR's MCP server, which gives Grok, Antigravity and Codex sessions their relay tools, uses the session's `OAR_AGENT_TOKEN`, or derives its own conversation's agent token from the relay's secrets file; it never uses the owner token. A step-only server uses the step token alone.

### The MCP forwarder of agy and Grok

agy and Grok reach the registered MCP servers through a small forwarder per server (`oar-mcp-bridge`) that their CLI starts. The forwarder never reads the relay's secrets file and makes no token itself:

- **The first token.** When the relay hands the session its MCP servers, the gateway makes a one-time code per server, bound to the session and that server, good for one use within 60 seconds and kept in memory only. Just before the CLI starts, the worker writes each code to `run/mcp-bridge/<session>/<server>.code` in the data folder: the folder owner-only (0700, on Windows an access list for the relay's user alone), the file 0600, written anew. The forwarder's command line names that path, no secret; its environment holds the data-folder variables only. The forwarder reads the file, deletes it, and swaps the code at the gateway (`POST /bridge/claim`) for a bridge token (`oarg2_…`) of that session and server. A second swap, a late one, or one for another server is refused.
- **Its reach.** A bridge token opens the gateway's path of its own server only, and the gateway still checks the session, the server and the session's tools on every call. It is not a gateway token (`oarg1_`) nor an agent token, nor the other way round: its signature has its own label.
- **Renewal.** At 80 % of its 24 hours the forwarder asks the gateway for a new one with the current one (`POST /bridge/renew`). The gateway refuses a token that has expired, one made before the session was archived or the server switched off or deleted, one made before the relay last started, and any while the session is archived, the server off, or the server off in the session's tools. After a refusal the forwarder renews no more and answers each call with the reason; the session's next CLI start brings a new code.
- **What stays behind.** The token lives only in the forwarder's memory. A process of the relay's user can read that memory, or take a code from its file in the moment before the forwarder does, as it can read the database.

### Agents managing MCP servers

Settings → **MCP servers** has two switches, both off by default: **Agents may manage MCP servers** and, under it, **Agents may add local (stdio) servers**. Only you set them (`PUT /api/settings/mcp-servers/agent-access`, person-only); no relay_tool field carries them, and an edit that names them is refused.

- **Who.** With the first switch on, this relay's own sessions use relay_tool's `list_mcp_servers`, `update_mcp_server`, `test_mcp_server` and `accept_mcp_tools`. A write needs a session's agent token; the `cli` token and a pipeline step only list (`MCP_READ_ONLY_CALLER`). A paired relay's agent is always refused (`MCP_PEER_REFUSED`), whatever the switches say. Switching off refuses the next call at once (`MCP_AGENTS_OFF`).
- **Local servers.** Adding a stdio server, turning a server into one, or changing its command, arguments, environment or folder needs the second switch as well (`MCP_STDIO_OWNER_ONLY`): such a server runs a program on this host.
- **The same rules as yours.** An agent's change goes through the same checks as yours in Settings: a new server starts off, its tools must be tested and accepted by the digest of the set it saw before it can be switched on, and an edit names its version (a stale one is `MCP_CONFLICT`).
- **Secrets.** An agent names a secret; it never reads a value, and no answer or notice holds one. With the first switch on, a session may also store one (`set_secret`): it creates a new secret, replaces or deletes one an agent made (any agent session, not only the one that made it), and replaces one you made only after you ticked *agents may replace* on it in Settings → Secrets. It never deletes yours, nor one a server still uses. Settings shows who made each secret; when you replace an agent's secret there, it is yours from then on. From then on the value is replaced by `[secret NAME]` in worker output and in MCP server results, like your own; an agent's value shorter than 8 characters is not scrubbed from worker posts.
- **What stays behind.** A value an agent passes inline (`value`) is in its CLI's own transcript on this host; OAR does not rewrite provider files. `value_file` avoids that: the agent writes the value to a file inside its session folder, and OAR reads it, stores it and deletes that source file. The file must be a plain file inside the folder: a link, a pipe or a file swapped while it is read is refused. Values are stored in the relay's database as they are, not encrypted.
- **Notices.** Every change an agent makes leaves a notice in your Inbox (who, what, the diff) until you dismiss it (`POST /api/inbox/mcp-agent-changes/dismiss`, person-only). So does every agent test of a server that names a secret. A paired relay's Inbox does not get them. A change is refused when its notice cannot be written.

#### A server that waits for you

An agent may name a secret you made in a server's auth, headers or environment, but such a server makes no connection until you accept it. That covers a server the agent added, one it pointed somewhere else (a changed transport, URL, command, arguments or folder), one whose environment or extra headers it changed, and one it pointed at another set of your secrets.

- **Pending.** The server's row in Settings → MCP servers says it waits for you, which of your secrets it names and where it points, with **Accept** and **Reject**. Its Test button is off. One Inbox notice says it waits. Until you decide, every way to it refuses with `MCP_SERVER_PENDING_OWNER` and sends nothing: a session's or pipeline step's call, the tool list, switching it on for a session, the bridge of an agy or Grok session, and the agent's `test_mcp_server`.
- **Accept** (`POST /api/settings/mcp-servers/:name/owner`, `{decision: "accept", ownerHash}`, person-only) stores a hash of where the server points, what it puts in its program's environment and its requests' headers (each entry by name, a written-out value also by value, a secret by name), and which of your secrets it names. It must be the hash you were shown: a server that changed since is refused with `MCP_SERVER_OWNER_CHANGED`. The server then works as usual: its tools still need accepting, and it still needs switching on.
- **Reject** switches the server off and takes your secrets out of its auth, headers and environment. The server stays, so you can see what the agent set up.
- **Again.** A later agent change of where the server points, of an environment or header entry (added, changed or removed), or of which of your secrets it names, makes it wait again. So does a new value of a secret there that an agent can write: one an agent made, or one of yours you let agents replace. Your own edits in Settings never do. Neither does an agent's change that leaves all of that as you accepted it.
- **Secrets agents made** do not count: a server that names only those works without you. When you replace such a secret's value in Settings it becomes yours, and a server an agent placed that names it waits from then on.
- Servers from before this release, and servers only you set up, never wait.

## Pipelines and secrets

The pipeline details are in [Pipelines](pipelines.md); what matters for security:

- **Rights.** An agent runs or edits a pipeline only with a grant for its session (run or edit), which you give on a card, unless you turned on that agents may run it (see [Rights](pipelines.md#rights)). Steps call the relay as an in-process `internal` principal limited to a fixed list of routes, and only for the step's own session.
- **Step tokens.** A step session whose only tool is `step_result` gets a step token (`oart1_…`), derived and not stored. It opens `POST /api/remote-relays/tool` for `step_result` on this relay, nothing else.
- **Secrets** (Settings → Security → Secrets, see [Secrets](pipelines.md#secrets)). Values are write-only: no route answers them. They are stored as entered in the database, filled into a step as `{{secret.NAME}}`, and replaced in step output by `[secret NAME]`. At most 200 secrets of 8192 bytes each.
- **HTTP steps.** An http step refuses private and reserved addresses (NAT64 and 6to4 forms included) unless the step sets `allow_private`, pins the DNS answer it checked, follows no redirects and reads at most 1 MB of the answer.
- **Script steps** run without a shell, in a working folder that must resolve inside the pipeline folder, with only allow-listed environment variables.
- **Webhooks.** `POST /api/pipelines/hooks/:hookId` needs no relay credential: it is gated by the hook's secret in `X-OAR-Hook-Secret`, compared in constant time with its SHA-256, and every refusal is the same 401. The secret is shown once; rotating it stops the old one at once. Bodies are capped at 256 KB, and each hook takes 30 calls a minute.
- **Run tokens.** A webhook's `202` carries a run token (`hrt_` and 32 random bytes), shown only there and stored as its SHA-256, tied to that run and that hook. Sent in `X-OAR-Run-Token`, it reads the run's state, the gates it waits at and the outputs the pipeline marks `hook_visible`, and answers only gates marked `hook_settle`, each once. Settling ends with the run; reading ends 24 hours after it. A new secret or deleting the hook ends the hook's tokens at once. The token and the hook are compared in constant time, every refusal is the same empty 401, bodies are capped at 256 KB, each hook takes 120 calls a minute, and the token is not logged.
- **Paired relays** read a run's files only as described under [What a key opens](#what-a-key-opens).

## Telegram and notifications

- **Bot tokens** are stored in plain text in `relay-secrets.json` under `bots`, next to the token hash. Webhook secrets are stored only as SHA-256.
- **Linking a chat** needs a single-use start code from Settings (10 minutes, 5 tries). Messages from every other chat are ignored, without an answer.
- **The webhook route** (`POST /api/telegram/:botId/webhook`) needs no relay credential. It checks Telegram's secret header in constant time, and every refusal is the same empty 401.
- **What the linked chat can do.** It prompts its linked sessions and answers plain ask cards; other cards are answered in OAR. **Whoever controls that Telegram account has prompt rights on those sessions.**
- **Agents writing to Telegram (relay_tool `notify`).** A session's agent sends a message, or its running turn's final reply (`forward_reply`), to the Telegram chat of the bots linked to its own session; the agent token's bound session is used, never a `conversationId` it names. It needs no "Agents may start and use sessions on this relay": like `ask`, it reaches nobody but you, in a chat you linked to a bot and a session you linked to that bot. It starts or prompts no session itself, but a reply you write in Telegram to its message comes back to that session as a prompt.
- **Limits.** At most 10 messages per session in an hour (a send that failed counts none), then 429 `NOTIFY_RATE_LIMITED`. An archived session (`SESSION_ARCHIVED`) and an import session (`PROJECT_IMPORT_ONLY`) are refused. The `cli` token acts in the name of whatever `conversationId` the body gives, so it can notify through the bots of any linked session.
- Which link sends what (every reply, or what the agent decides) is your setting alone; no agent route changes it.

## Install, update and supply chain

- **Updates.** **Update** in Settings and `oar update` run `npm install -g --ignore-scripts @oar-sh/oar@<version>`. The version comes from `https://oar.sh/latest.json`, which is not signed: integrity rests on HTTPS and the npm registry. After the restart the relay checks that the running version is the one it installed, and shows a failure with npm's log otherwise. Updating is the person's (`POST /api/update/*`). See [Updating](install.md#updating).
- **The update check** is off until you turn it on. `OAR_NO_UPDATE_CHECK=1` in the relay's environment blocks every check, manual ones included.
- **Agent SDK store.** Agent SDKs (Claude, Cursor, Gemini, OpenAI and Codex's build; koffi on Windows) are installed on demand from the exact pins and lockfiles shipped in `server/agent-sdks/*/`, with `npm ci --ignore-scripts` and an npm environment cleaned of package and lifecycle variables. `oar sdk install` and `POST /api/agent-sdks/install` are the person's. See [Agent SDKs](install.md#agent-sdks).
- **Dependencies.** Every dependency is an exact pin. A git checkout installs with pnpm, pinned with its SHA-512 in `package.json`, from `pnpm-lock.yaml`; `package-lock.json` is gone and refused. `pnpm-workspace.yaml` sets a 21-day minimum release age (exceptions by exact version, which a test expires), `trustPolicy: no-downgrade`, `blockExoticSubdeps`, `ignoreScripts` and `strictDepBuilds`, and runs no dependency's build scripts. `.npmrc` sets `min-release-age=21`, `allow-git=none`, `allow-remote=none` and `ignore-scripts=true`.
- **Trust check.** `scripts/npm-trust-check.mjs` refuses a locked version whose publish evidence (provenance, trusted publisher) is weaker than an earlier version's, in the pnpm lock and the agent SDK lockfiles alike (exceptions in `scripts/npm-trust-exceptions.json`). The lock reader fails closed on anything it does not know.
- **Release packing** needs npm 11.17 or later and below 12, writes the published shrinkwrap from the pnpm lock (registry URLs and SHA-512 integrity only), runs the trust check without a way to skip it, and packs with `--ignore-scripts`. CI checks the pnpm tarball's SHA-512 before it installs.

## Logs, data and telemetry

- **Logs.** Every prefixed credential, file capability and media tag is cut out of the relay's log by its shape, and saved provider keys by their text (see [Redaction](#redaction)). Worker logs redact their own provider's key.
- **The data folder** holds the database (sessions, settings, provider keys, pipeline secrets, the tokens of older paired relays) and `relay-secrets.json` (the token hash, the agentKey, Telegram bot tokens). Both are owner-only. A token or key that was stored and later removed can stay readable in the database's free pages and its write-ahead file until SQLite reuses them.
- **Availability.** Stopping idle session workers is off by default, and replacing workers that run old code after an update happens only between turns; neither changes who may do what.
- **Telemetry.** OAR has no telemetry. Its only request to oar.sh is the update check, which is off until you enable it. Provider CLIs are another matter: agy's quota check, which runs only when you click **Check quota now**, sends Google's telemetry (see [Antigravity](#antigravity-agy)).

## Host checklist

OAR is only as private as the host account it runs under. On Linux and macOS, `oar setup`, the launcher and every relay start make the data, log and diagnostics folders owner-only (0700) and open their log files 0600, and every backup does the same for the backup folder. A folder that was looser, such as 0775 under a umask of 002, is tightened, and the log says so once. OAR tightens only folders that are yours: one of another user, such as a shared `/tmp` or `/var/log`, or a backup folder set in `dbBackups.dir` that is not yours, is left as it is, and the log says so. Windows has no such modes: there the folders keep the permissions of the folder they sit in. `oar setup` ends with a pointer to this list, and `oar status` warns when the data folder or your home folder can be read by others.

The rest is up to you. OAR gives advice here and never changes sshd or any other host setting.

- **Home folder:** not readable by others (`chmod 700 ~`). The state root, agent worktrees and the CLIs' own credentials live under it.
- **SSH:** no root login and no password login. In `/etc/ssh/sshd_config`, set `PermitRootLogin no` (or `prohibit-password`) and `PasswordAuthentication no`, then reload sshd.
- **Backups and the data folder** are secrets: the database holds provider keys, pipeline secrets and the tokens of paired relays. Keep copies owner-only, and encrypt them once they leave the host.
- **Heap snapshots:** near its heap limit the relay writes one snapshot to `diagnostics` in the data folder (see [The relay ran out of memory](troubleshooting.md#the-relay-ran-out-of-memory)). It holds everything in memory, tokens and keys included. Delete it once it has been read, or turn snapshots off with `"heapSnapshots": false` in `config.json`.

## What agent tokens do not close

Agents no longer find the relay token anywhere (environment, command line, config, logs, transcripts), and a leaked one can be replaced. This is not a sandbox: an agent runs as the same user as the relay and can still:

1. **Write** `relay-secrets.json`, `config.json`, the database or the relay's code, then ask for a restart (agents may queue one), and so install a token of its own. The relay only notices: at its start it compares the token hash in the file with a copy in its database, and when they differ without an OAR rotation it logs "The relay token was changed outside OAR" (and keeps that warning until it is acknowledged). A token put back into `config.json` by hand becomes the relay token again, and is reported the same way. This is detection, and an agent that edits the file can get past it: the relay takes a rotation the file says it made itself, later than the database's copy, as one it made before a crash, so a forged file that says so raises no warning. Editing the database copy as well works too. Reading that file also gives it the agent key, from which it can make any session's agent token: binding a token to its session keeps agents' tools apart, it does not stop an agent that sets out to act as another session (agent tokens never reach the person's routes either way).
2. Run `oar setup --new-token` or `oar url --sign-in` behind a fake terminal. Typing NEW, the terminal check and the check for `OAR_AGENT_TOKEN` are friction, not a boundary.
3. Read the cookie jar and the site storage of a browser on the relay host (same user), or attach a debugger to the relay or to that browser. A browser there holds its session's cookie and its proof key, and both together are a full person session: the agent can then do whatever you can in the web UI, answer cards, sign other browsers out, make sign-in links, and generate a new relay token, which it then knows. To recover from a stolen session: generate a new relay token with *Also sign out every other browser* ticked (Settings → Security, or `oar setup --new-token --sign-out-browsers` in a terminal on the relay host if no browser of yours is still signed in). Without that box, or that flag, a new token signs no browser out.
4. Read the credentials this relay holds for paired relays (stored in its database): their keys for this relay, and the token of a relay that has no key yet. A key opens only the relay routes there, and is revoked with **Revoke key** on that relay. The same goes for the provider keys, pipeline secrets and Telegram bot tokens in the data folder, and for a bridge or tap token in a worker's memory.
5. Find a plain copy of the relay token from before this version: shell history, old backups, a rescued `config.json`. Replace the token after the upgrade if agents ran on this relay before; the web UI shows a one-time notice that recommends it (dismissed once for the relay, not per browser). One copy can stay in a process: a relay that `oar copilot` of an earlier version, or a manual `--token`, started keeps the old token on its supervisor's command line, where other programs of the host can read it, until the relay is stopped and started once. After a rotation that token is refused (401); the relay's notice about the token on the command line and the upgrade note in [Install](install.md) ("stop and start once before you generate a new token") cover it.
6. End the relay: a process of the same user can kill it, mint the `cli` agent token (`oar agent-token`) or run `oar stop --now --yes`, so the `oar` command's stop, its y/N question and `--yes` are conveniences, not a protection (see [The `cli` token and host scripts](#the-cli-token-and-host-scripts)).
7. Reach the cookie-only content routes (listed under [The session's proof key](#the-sessions-proof-key)) with the cookie your browser sends to a server the agent runs on another port of the relay host: attachments, generated pictures and indexed media, by their id or hash. Files by path are not among them (they need the proof key or a file capability). Its own agent token reads all of these anyway; the cookie adds nothing to that.
8. Get a browser session, and with it the person's rights: mint the `cli` agent token (`oar agent-token`), call `POST /api/auth/signin-codes/terminal` over loopback for a sign-in code and exchange it at `POST /api/auth/session`. The control is the new sign-in notice and its push to every other browser, sent before the sign-in completes and kept even if the new session then signs all others out, "via the terminal" in the list of browsers, the log line and the limit of 3 codes in 10 minutes. It is not a boundary: sign such a browser out in Settings → Security, then replace the relay token if you suspect more.
9. Get around a session's tool selection (🧰 Tools): it is a selection, not a sandbox. With relay_tool or preview off, the relay refuses that session's agent token on `POST /api/remote-relays/tool` and on `/api/previews` (403 `TOOL_DISABLED`, read from the database on every call); it does not check the person, the `cli` token, a pipeline step's token or a paired relay's key. Everything else under [What an agent token may do](#agent-tokens) stays open to that token, among it compacting a session into a new one, and ending any session's subscriptions and schedules. The built-in tools that are off are kept from the agent as far as its provider allows (see [Tool selection per provider](providers.md#tool-selection-per-provider): Cursor's sub-agents keep their own, Grok's cannot be switched), and a session with shell on can do the same work with commands, or mint the `cli` token (`oar agent-token`) and call any route an agent may.
