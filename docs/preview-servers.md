# Preview servers

Publish a local dev server on a public URL so you can open it from a phone, send
it to someone, or point a webhook at it — without exposing the relay.

A preview is a token-addressed passthrough to a port that is *already listening*
on the relay host. The relay never starts, supervises or restarts your dev
server; that stays an ordinary backgrounded task with its own stop button.

## The isolation model, in one paragraph

Previews are served by a **second HTTP listener on its own loopback port**,
published on a **hostname of its own**. The relay's express app — `/api`,
socket.io, the SPA, `/shared/:token`, session-worker paths — is not mounted on
that port, so preview traffic cannot reach relay functionality: it does not
exist there. Because the hostname differs from the relay's, a previewed app's
JavaScript is also a different origin: it cannot send the relay's auth cookie,
cannot read any relay API response (the relay sends no CORS headers), and cannot
read the relay SPA's storage. Both controls are independent, and neither relies
on the other.

## Operator setup

Ships disabled. Three things to configure:

1. **A hostname you control**, separate from the relay's. It must differ by
   *hostname*, not just port — cookies ignore ports, so `relay.example.com:3334`
   would still share the relay's cookie. The relay refuses to start the lane if
   the hostnames match.
2. **A front proxy** pointing that hostname at the preview port.
3. **The `previews` config block.**

```jsonc
// server/config.json
{
  "publicHostnames": ["relay.example.com"],   // the relay's own public hostname(s)
  "previews": {
    "enabled": true,
    "port": 3334,                              // default: config.port + 1; 0 = ephemeral
    "bindHost": "127.0.0.1",
    "publicBaseUrl": "https://preview.example.com",
    "allowedTargetHosts": [],                  // extra upstreams beyond loopback
    "maxLive": 8
  }
}
```

Environment overrides: `COPILOT_PREVIEWS_ENABLED` (`1`/`true` or `0`/`false`),
`COPILOT_PREVIEWS_PORT`, `COPILOT_PREVIEWS_BIND_HOST`,
`COPILOT_PREVIEWS_PUBLIC_BASE_URL`, `COPILOT_PREVIEWS_ALLOWED_TARGET_HOSTS`
(comma-separated). `previews.allowPublicBind` and `previews.maxLive` are read
from the config file only. `previews.maxLive` is only the starting value of
**Maximum live previews** in Settings → Previews: once that slider is saved, its
value is the limit.

`publicHostnames` is what the same-hostname interlock checks against, so list
every hostname the relay itself answers on.

### Front proxy — Caddy

```
preview.example.com {
    reverse_proxy 127.0.0.1:3334
}
```

### Front proxy — cloudflared

Add a second public hostname to the existing named tunnel (dashboard: *Public
Hostnames → Add*, or in `config.yml`):

```yaml
ingress:
  - hostname: preview.example.com
    service: http://127.0.0.1:3334
  - hostname: relay.example.com
    service: http://127.0.0.1:3333
  - service: http_status:404
```

A single-label hostname under a zone you already have (`preview.example.com`) is
covered by Cloudflare's Universal certificate. A two-label wildcard
(`*.preview.example.com`) is not, and would need Advanced Certificate Manager —
which is why previews are namespaced by path rather than by subdomain.

### Startup interlocks

The lane refuses to come up — logging the reason and leaving the relay running
normally — if `publicBaseUrl` is missing or shares the relay's hostname, if the
port collides with the relay or CLI port, or if `bindHost` is non-loopback
without `previews.allowPublicBind`. Each one is load-bearing for the isolation
argument, so none of them degrade to a warning.

## Using a preview

Three ways in, all backed by the same API:

1. **Ask the agent.** "Show me a preview of this" / "start the dev server and host
   it". Claude, Claude API and Cursor sessions have a first-class `preview`
   tool, and so does Grok, through OAR's MCP server (unless the relay runs
   with `OAR_MCP_SERVER=0`). Copilot, and Grok without the MCP server, are
   taught the HTTP API through injected instructions. Tool and instructions drive the same API,
   so the semantics are identical.
2. **`/preview` in the composer.** Client-side, works on every provider, costs no
   agent turn:

   ```
   /preview 5173 web app        publish a port
   /preview ./dist built site   publish a directory (static mode)
   /preview list                list live previews
   /preview close [prefix]      close one (no arg + one live preview → close it)
   ```

3. **The API directly** — register **first** so you know the base path, then
   start the dev server with it:

```bash
curl -sX POST http://127.0.0.1:3333/api/previews \
  -H "authorization: Bearer $OAR_AGENT_TOKEN" -H 'content-type: application/json' \
  -d '{"port":5173,"label":"web app"}'
# → {"url":"https://preview.example.com/test_<token>/","basePath":"/test_<token>/"}
```

Then start the app so it fits under that `basePath`: see
[Making an app work under a subfolder](#making-an-app-work-under-a-subfolder).

A card appears in the conversation's background-task panel with **Open**, **Copy
link** and **Close**; the settings modal's *Live previews* section lists every
preview across all sessions, with when it was published and last opened.

An agent sees only its own conversation's previews: the tool's `list` shows
them and nothing else, and its `close` refuses another conversation's preview
with a 403 that says so. Agents that use the HTTP API instead of a tool
(Copilot, and Grok without the tool server) are taught the same calls with
their conversation already written in. The relay-wide view is yours, in
Settings → Previews (and `/preview list`). The relay enforces the scope on
every request that names a conversation — the `conversationId` query, or the
`X-Relay-Conversation-Id` header every session worker and the agents' tool
server send; a conversation's id and its session id count as the same
conversation.

An agent calls with its session's agent token (`OAR_AGENT_TOKEN`), which is
bound to its conversation: the relay takes the scope from the token, not from
the request. Without a conversation named it lists, publishes and closes that
conversation's previews only; naming another one gets 403
`AUTH_PERSON_REQUIRED`, and the `cli` agent token (`oar agent-token`) gets no
previews at all. A session whose preview tool is switched off in its
settings gets 403 `TOOL_DISABLED` on all three routes, read fresh on every
request; the owner's calls are not affected. Only the relay token and your
signed-in browser get the relay-wide view. This keeps agents' tools apart; it is not a wall against an
agent that sets out to act as another session (see
[What agent tokens do not close](security.md#what-agent-tokens-do-not-close)).

Previews never expire, and they survive a relay restart (an update, a queued
restart, a crash): the relay keeps them in its database and restores them when
it starts, so a link you handed out keeps working. A preview ends when you
close it, when you delete its conversation (archiving keeps it), or when a
restart finds it no longer valid:

- a **folder** preview whose folder is gone or no longer inside its
  conversation's workspace root;
- a **port** preview after the machine rebooted — the dev server is gone then,
  and the port may later belong to something else;
- a preview whose conversation no longer exists.

"Rebooted" means a new boot of the kernel. Linux and macOS report one
reliably. Windows has no such id, so the relay compares the boot time derived
from the uptime: a **Restart** counts as a reboot, but with *fast startup* on
(the default) **Shut down** and power-on resume the hibernated kernel and keep
the uptime, so a port preview from before comes back and reaches whatever
listens on its port then.

A check that cannot answer — the database is busy, the folder cannot be read
for a reason other than being gone — does not end the preview; the log says
so. The preview is not served meanwhile: Settings → Previews and the tool's
`list` show it as not served (`unverified`), it counts towards the limit, and
it can be closed. The relay checks it again every 15 s and brings it back
under its link as soon as the check answers; publishing the same port or
folder again in its conversation does the same at once, unless the conversation
is gone. A preview that still cannot be checked after ten minutes is ended,
and the log says so.

A write to the database that fails is retried (every 15 s and at shutdown), so
a closed preview does not come back and a new one is not lost. While the
database stays locked the relay waits on it once per round, and a shutdown
waits a quarter of a second on it at most. If the relay's database has a
`previews` table it cannot use, previews work as before this change — in
memory only, until a restart — and the log says so once.

Publishing the same port or folder again in the same conversation returns the
existing preview (same link, label unchanged) instead of a new one. At most
**Maximum live previews** (Settings → Previews, 0 to 128, default 8 or
`previews.maxLive` until saved) are live at once; a change applies to the next
new preview, without a restart. The refusal (429) names the limit, the oldest
previews and how to close them. Lowering the limit closes nothing, and a restart
restores every stored preview even after it was lowered; new ones are refused
until enough are closed. At 0 no new preview is published: the refusal says the
limit is 0 and where to raise it. A saved value must be a number (or a plain
decimal like `"12"`) of 0 or more; anything else, a negative included, is
refused with 400. Decimals are rounded, and above 128 becomes 128. Only the
owner can change the setting; an agent token can read it
(`GET /api/settings/preview-max-live`) but not save it, and a paired relay's
key can do neither.

| Endpoint | Purpose |
| --- | --- |
| `POST /api/previews` | `{conversationId?, port \| dir, host?, label?}` → `{url, basePath, preview, existing}` |
| `GET /api/previews` | All live previews; scoped to one conversation by `?conversationId=` or the `X-Relay-Conversation-Id` header |
| `DELETE /api/previews/:token` | Close one. The dev server is untouched. Scoped like `GET`: another conversation's preview is refused with 403 |
| `GET /api/settings/preview-max-live` | `{maxLive, min, max, default}`: the limit in force, shown clamped into 0..128 |
| `POST /api/settings/preview-max-live` | `{maxLive}`: not a number, or below 0, refused (400); decimals rounded, above 128 saved as 128; owner only (403 for an agent token or a paired relay's key) |

A preview published while an agent turn is running is also pinned into the
transcript as a compact link card on that response (it shows a `closed` badge
once the preview is gone). Manual `/preview` publishes stay panel-only. A
publicly shared transcript shows such a card with its label only — never the
token or the link — and every preview link quoted in it (reply text, thoughts,
tool lines, sub-agent runs) has its `test_<token>` part replaced by
`[preview link removed]`, also with the `_` written as `%5F`. A link may be
cut short — a reply still being written, a turn that failed inside it, a line
capped at a length — so the rule does not ask for a whole token: `test_`
followed by eight or more hex digits is replaced wherever it stands. At most
seven of a token's 32 characters can therefore remain, far too few to guess
the rest from. The bare token of any preview the relay knows, of whatever
conversation, is replaced as well, from its first eight characters on. The
price is small: a name such as `test_add` or `test_1` stays as written, and
only `test_` with eight or more hex digits behind it (`test_deadbeef`) shows
the replacement in a shared transcript.

## Static previews (`dir` instead of `port`)

`POST /api/previews {"dir": "./dist"}` serves the directory **in-process** — no
dev server, no `python -m http.server`, nothing left running. Use it for build
outputs, mockups, single HTML files, coverage reports.

- The directory is resolved against the conversation's workspace root and must
  live inside it (realpath-checked at registration and on every request, so
  symlinks cannot walk out — even ones created later).
- Dotfiles and dot-directories (`.git`, `.env`, …) are never served, nor are
  `*.pem`, `*.key`, or `id_rsa*`-style key files.
- `index.html` is served at directory paths; everything is `no-store`.
- Static previews are always `online` (there is no upstream to die) and refuse
  WebSocket upgrades.

Relative asset paths work as-is, and so do paths that carry the prefix
(`/test_<token>/assets/app.js`). Root-absolute ones without it
(`/assets/app.js`) do not — same subfolder contract as port previews.

All three need a credential of the relay (an agent token only for its own conversation) and are only on the relay port. The preview
listener itself has no management surface at all.

## Making an app work under a subfolder

Every preview shares one preview origin and is namespaced by `/test_<token>/`.
The proxy **removes that prefix** before it forwards a request: for
`/test_<token>/about/` the app receives `/about/`, and the prefix travels in
`X-Forwarded-Prefix`, without its trailing slash (`/test_<token>`). The proxy
also passes `X-Forwarded-Host`, `X-Forwarded-Proto` and `X-Forwarded-For`,
rewrites `Location` headers on redirects (a redirect to `/x` lands on
`/test_<token>/x`), and scopes `Set-Cookie` to the prefix — but it does **not**
rewrite HTML, CSS or JS bodies.

So an app fits when the URLs in its pages are relative or carry the prefix, and
it answers the paths that arrive without the prefix. Two ways to miss:

- **Root-absolute URLs** (`/assets/app.js`) send the browser to the root of the
  preview origin, where no preview lives. Those requests get the listener's
  `No such preview` page (404), and the page shows without its assets.
- **A setting that makes the server expect the prefix on every request** — a
  dev server's base path, a router mounted at the prefix — never matches,
  because the prefix is gone by the time the request arrives.

`PREVIEW_BASE` below stands for the `basePath` the create call returned
(`/test_<token>/`); set it yourself when you build or start the app.

**A built site** — build with the prefix as its base and publish the output
folder as a [static preview](#static-previews-dir-instead-of-port). The
listener serves `/test_<token>/…` from the folder, so prefixed and relative
URLs both work. Publish the output folder first (empty is fine) to learn the
prefix, then build into it.

**Vite** — `PREVIEW_BASE=/test_<token>/ vite build` with the config below, and
publish `dist/` as a folder. The dev server with `base` set to the prefix does
not fit on its own: it answers `/` with a redirect to `base`, which loops
through the proxy, and answers nothing else outside `base`. Run it behind the
[re-prefix proxy](#the-re-prefix-proxy): pages, modules and the hot-reload
WebSocket all connect through it (a live update in a browser not checked).

```js
// vite.config.js
export default defineConfig({ base: process.env.PREVIEW_BASE || '/' });
```

**Next.js** — a static export, published as a folder:

```js
// next.config.mjs
const base = (process.env.PREVIEW_BASE || '').replace(/\/$/, '');
export default { output: 'export', basePath: base, trailingSlash: true };
```

Create `out/`, publish it with `{"dir": "out"}`, then
`PREVIEW_BASE=/test_<token>/ next build`. Pages, links and `/_next/` assets
all land under the prefix; build again after a change. An export has no
server-side features (see Next's static export guide). `next dev` with
`basePath` answers 404 to every request, because none carries the prefix; it
works behind the [re-prefix proxy](#the-re-prefix-proxy), with `basePath` and
`assetPrefix` both set to the prefix without its trailing slash (hot reload
not checked).

**SvelteKit** — `kit.paths.base`. Not checked against the listener; SvelteKit
runs on Vite, so expect the same: a static build published as a folder fits,
the dev server needs the re-prefix proxy.

**Express** — mount the routes at `/`, since the app receives unprefixed
paths, and build links from `X-Forwarded-Prefix`:

```js
app.use((req, res, next) => {
  res.locals.base = `${req.get('x-forwarded-prefix') || ''}/`;
  next();
});
// in a template: <link rel="stylesheet" href="<%= base %>style.css">
```

Redirects need no prefix: the proxy rewrites `Location`. A router mounted at
the prefix (`app.use(PREVIEW_BASE, router)`) never matches.

**Wrangler / Workers** — `wrangler dev --port 8787`; the handler receives
unprefixed paths, so route on those and build links from `X-Forwarded-Prefix`
or keep them relative.

### The re-prefix proxy

For a dev server that answers only under its base path: a small proxy that puts
`X-Forwarded-Prefix` back in front of the path, for requests and for WebSocket
upgrades (hot reload). Publish the proxy's port, not the dev server's:
publish 5174, start the dev server on 5173 with `PREVIEW_BASE` set to the
returned `basePath`, then `node preview-prefix.mjs 5174 5173`.

```js
// preview-prefix.mjs <port> <dev-server-port>
import http from 'node:http';
import net from 'node:net';

const [port, target] = process.argv.slice(2).map(Number);
const prefixed = (req) => {
  const prefix = req.headers['x-forwarded-prefix'];
  return prefix && !req.url.startsWith(`${prefix}/`) ? prefix + req.url : req.url;
};

const server = http.createServer((req, res) => {
  const upstream = http.request(
    { host: '127.0.0.1', port: target, method: req.method, path: prefixed(req), headers: req.headers },
    (answer) => { res.writeHead(answer.statusCode, answer.headers); answer.pipe(res); },
  );
  upstream.on('error', () => { res.writeHead(502); res.end(); });
  req.pipe(upstream);
});

server.on('upgrade', (req, socket, head) => {
  const upstream = net.connect(target, '127.0.0.1', () => {
    const lines = [`${req.method} ${prefixed(req)} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
    upstream.write(head);
    upstream.pipe(socket).pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

server.listen(port, '127.0.0.1');
```

## What to keep in mind

- **The link is public.** The token (128 bits) is the only credential. Anyone
  who has the URL reaches the app — that is the point, but it means a preview of
  something with real data is a real exposure. Close it when you are done.
- **Previews share an origin with each other.** Cookies are scoped to each
  preview's path and tokens are unguessable, but two previews are not fully
  isolated from one another the way each is from the relay.
- **Loopback only, by default.** Targets must be on `127.0.0.0/8` or `::1`
  unless listed in `allowedTargetHosts`, and the relay's own ports are refused
  outright — publishing the relay port would put the relay UI on the public
  preview host.
- **`offline` is not `closed`.** A TCP probe every 15s (and once right after
  the relay starts) badges the card when the dev server stops answering; the
  token stays registered, so restarting on the same port revives the same URL.
- **A port link follows the port.** Until the machine reboots, a port preview
  reaches whatever listens on that port — also another app started there later.
  On Windows with fast startup, a shut-down and power-on is not a reboot (see
  above). Close previews you no longer need.
- **Logs name a preview by a short hash**, never by its token.
