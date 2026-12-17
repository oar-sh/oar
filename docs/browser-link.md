# Browser link

Browser link lets agents look at the pages you are working on in your own
Chrome: the OAR browser extension links a Chrome profile to the relay on the
same machine, you share single tabs in it, and an agent inspects them with
`relay_tool`'s action `browser`. It sees only the tabs you share, in the mode
you give each, and only after you allow it on a card.

The extension is a separate program: install it in Chrome on the machine the
relay runs on. This page covers the relay's side: pairing, the setting and
the card, what agents can do, and the protocol both sides speak.

## Linking a browser

1. Open **⚙️ Settings → Browser link** and tap **Make a pairing code**. The
   code (`oarbc1_…`) works once, for 10 minutes; a new code replaces the last.
2. In the extension, enter the relay URL that the tab shows under **Relay URL
   for the extension** (`http://127.0.0.1:<port>`, for example
   `http://127.0.0.1:3333`) and the code.
3. The extension trades the code for a key of its own (`oarb1_…`) and connects.
   **Linked browsers** lists it: its label, *Connected* or *Not connected*,
   when it was linked and last seen, its extension id and the tabs it shares.
   An entry that is not connected, with a later pairing of the same browser
   name, shows *replaced* with the time of that pairing until it is revoked or
   connects again. Two connected browsers with the same name (the extension's
   default is "Chrome") are both working, and neither is marked. Every entry
   that is not replaced has the hint *Share from the copy with this ID. Another
   copy of the extension cannot reach agents.* The extension's manifest has a
   fixed key, so its id is the same in every folder. A copy with another id
   (one loaded before the key was added, or with an edited manifest) is another
   browser to this relay, and its shares never reach it. All of this is
   read off the list; nothing extra is stored.
   **Revoke** removes the link and closes its connection.

Pairing and the connection work over loopback only: the extension must run on
the relay's machine. The relay refuses both when a request came through a
tunnel or a proxy, even one on the same machine. Linking the same extension
again replaces its link (and its key).

## The setting and the card

Two things must say yes before an agent reaches a browser:

- **Agents may use linked browsers** (Settings → Browser link, off by
  default, a setting of the relay). With it off, every call answers
  `REMOTE_RELAY_BROWSER_DISABLED`, and no agent gets the [tab events](#tab-events).
- **The card.** The first `browser` call of a conversation shows a card with
  the op and the tab: **Allow once** (this call only), **Allow for this
  session** (this conversation's later calls ask nothing, whatever op and tab,
  debug ops included) or **No** (`REMOTE_RELAY_BROWSER_DECLINED`). It shows in
  every relay mode: plan, ask, agent and autopilot. Calls that arrive while
  the card is open wait for it: Allow for this session lets them through, No
  refuses them, and after Allow once each asks on a card of its own. An op
  that needs debug mode says on the card that it can run code in the page and
  change it.

`relay_tool` reaches a linked browser with the setting on, even when no relay
is paired and agent sessions are off. `list_relays` shows the relay then, with `browser: { linked, connected, tabs }`
(counts only); `relay_info` shows the same.

## Tabs and modes

The extension decides what is shared: a tab is shared when you share it there,
in one of two modes, and stays shared until you stop it, pause it or it
expires. The relay keeps the shared tabs from the extension's last `state`
message (`tabId`, `url`, `title`, `site`, `mode`, `paused`, `expiresAt`).

| Op | Mode the tab needs | What it is for |
|---|---|---|
| `status` | none | the extension and its link |
| `tabs` | none | the shared tabs; answered by the relay itself, without a round trip |
| `open` | none | ask you to share a tab (waits up to 2 minutes for you) |
| `dom` | look | the page's elements |
| `styles` | look | computed styles |
| `layout` | look | sizes and positions |
| `scroll` | look | scroll the page or an element |
| `screenshot` | look | a picture of the tab |
| `console` | look | the page's console messages |
| `network` | look | the page's requests |
| `eval` | debug | run JavaScript in the page |
| `cdp` | debug | a Chrome DevTools Protocol command |
| `emulate` | debug | emulate a device, a viewport or a media feature |
| `navigate` | debug | load another address in the tab |
| `reload` | debug | reload the tab |

A tab shared in debug mode takes the look ops as well. A debug op in a tab
the extension's last `state` shows shared in look mode is refused by the
relay itself with the extension's code `DEBUG_MODE_REQUIRED`, and nothing is
sent to the browser. The card comes first: after your Allow, the call is
refused that way, so a tab you switch to debug mode while the card is open
counts. `args` go to the
extension as they are; the extension's own documentation lists what each op
takes.

## The `browser` call

```json
{"action":"browser","relay":"this","op":"dom","tab":12,"args":{"selector":"main"},"timeout_ms":60000,"browser_link":"bl_fixture1"}
```

- `relay`: `"this"` (or this relay's name), or a paired relay (below).
- `op`: one of the ops above. `tab`: a `tabId` from `tabs`; `status`, `tabs`
  and `open` need none.
- `timeout_ms`: how long the op may take, 1000 to 300000, default 60000.
- `browser_link`: which linked browser (`bl_…`), when several are connected.
  Without it the relay takes the browser that shares `tab`, else the only
  connected one.

The answer is `{ ok: true, result }` or `{ ok: false, code, error }`. The
extension reads its own limit from `args.timeout_ms` (the agent's own when it
set a number there, kept within 1000 to 300000, else `timeout_ms`) and gives
up 10 s after it. The relay
waits 15 s longer than the longer of the two, and a paired relay's caller 20 s
longer; `open` waits at least 135 s (140 s across relays). An agent's stop or
a turn that ends cancels the call: the extension gets a `cancel` and the answer
is `CANCELLED`.

| Code | Meaning |
|---|---|
| `REMOTE_RELAY_BROWSER_OFFLINE` | no linked browser is connected (or the named one is not) |
| `REMOTE_RELAY_BROWSER_DISABLED` | the owner's setting is off |
| `REMOTE_RELAY_BROWSER_DECLINED` | you said No on the card |
| `REMOTE_RELAY_BROWSER_AMBIGUOUS` | several browsers could take the call; the answer lists them in `links`, name one with `browser_link` |
| `REMOTE_RELAY_BROWSER_TIMEOUT` | the browser did not answer in time |
| `NO_TAB`, `TAB_NOT_SHARED`, `DEBUG_MODE_REQUIRED`, … | the extension's own codes, passed on as they are |

Each call leaves one line in the log of the relay that holds the browser, and
a call refused before it got there (the setting, the card, the rate limit, a
locked relay) one in the log of the relay that refused it:
`[browser-link] <op> tab=<id> link=<id> conv=<8 characters> from=<relay> → ok|<code> <ms>ms`.
It never holds the op's arguments or its result.

## Screenshots

An image in a result (a `screenshot`) is written to a file on the relay whose
agent asked, and the answer carries
`image: { path, width, height, mime, bytes }` instead of the data. The agent
shows it with a markdown image of that path. The files live in
`<data folder>/browser-screenshots/<conversation>/`, readable by the relay's
user only (PNG, JPEG or WebP, checked against their first bytes). They are
pruned after each new file and when the relay starts: files older than 14
days, then the oldest first while all of them together are past 1 GB.

## Across relays

An agent on relay A can use a browser linked to relay B:

- **On relay B** (where the browser is): its owner ticks **may use my linked
  browsers** on relay A's row in Settings → Relays (off by default; an
  inbound-only row has it too), and has **Agents may use linked browsers** on.
- **On relay A** (where the agent runs): relay B is unlocked in the
  conversation (mentioned, as for every paired relay) and has the permission
  `full`. The card shows on A, to you, as for this relay's own browsers.

Relay A sends the call to B with its key (`POST /api/remote-browser/call`).
B takes it only from a current pairing, with its inbound switch on, its
setting on and `browserAccess` for A, and shows no card of its own. A
screenshot comes back as data and is written on A. Without `browserAccess`
the answer is `REMOTE_RELAY_FORBIDDEN`; a relay on an older OAR answers
`REMOTE_RELAY_UNSUPPORTED`. A relay that takes such calls says
`remoteRelays.browser: 1` in its identity.

## Tab events

`subscribe` with `events: ["browser_tab_shared", "browser_tab_unshared"]`
wakes an agent when you share a tab or stop sharing one. The events come only
when named, and need no `sessions`. An unshared tab says why: `closed`,
`paused`, `expired` or `disconnected` (a browser that stays away longer than
30 s).

They follow **Agents may use linked browsers**, like a browser call, because
a tab's address and title can say as much as the page itself. They need no
card of their own: a subscribe that names only them watches no session.

- **Setting off:** a subscribe that names either event is refused with 403
  `REMOTE_RELAY_BROWSER_DISABLED`, before any card, and nothing is stored.
  That holds even when other events are named beside them.
- **Setting switched off later:** switching it off stops new tab events and
  drops the ones this relay still holds: those waiting in the 30 s batching,
  a digest or quiet hours, or for a paired relay's next fetch. Switching it
  on again before they would have gone out brings none of them back. The
  subscription stays. Each event is also checked when it happens and when it
  would go out.
- **Already on its way:** a tab event already written into an event message
  that is waiting in the agent's queue can still reach the agent after the
  switch.
- **Setting on again:** later events come; the ones from while it was off do
  not.
- **On a paired relay:** that relay's own setting must be on, and it must
  have given this relay `browserAccess`. Without the setting the answer is
  `REMOTE_RELAY_BROWSER_DISABLED`; without access it is
  `REMOTE_RELAY_FORBIDDEN`. Both are checked again at each event and before
  each fetch. The check covers only events still held on the relay with the
  browser: an event the watching relay has already fetched may still be
  delivered there, with its own batching, digest or quiet hours. The watching
  relay's own setting is about its own browsers and changes nothing here.

## The protocol, in short

- **Pairing:** `POST /api/browser-link/pair` with `{ code, extensionId,
  userAgent?, label? }` and the extension's own `Origin`
  (`chrome-extension://<id>`, 32 letters a to p) answers
  `{ key, linkId, relay: { id, name } }`. The relay keeps only the key's
  SHA-256.
- **The socket:** `GET /api/browser-link/socket` (a WebSocket upgrade), from a
  linked extension's `Origin` only. Within 5 s: the relay sends `challenge`
  with a nonce, the extension answers `hello` with an HMAC proof over it made
  with the key's hash, and the relay answers `welcome` with its own proof
  over the extension's nonce. The key itself never travels after pairing.
- **Frames after `welcome`:** the extension sends `state` (its shared tabs),
  `result`, `ping` (every 20 s; the relay answers `pong`) and `bye`; the relay
  sends `call` and `cancel`. A link without any frame for 60 s is dead.
- **Close codes:** 4400 protocol error, 4401 unauthorized (a wrong proof, or
  the link was revoked), 4403 forbidden (another origin), 4409 replaced (one
  live socket per link: a new one closes the old), 4429 locked.

## Limits

- Frames up to 48 MB. A screenshot of about 25 MB is about 33 MB as base64,
  which fits in one frame with room for the rest of the message.
- Ten wrong pairing codes or proofs within a minute lock pairing and new
  connections for the rest of that minute (429 `BROWSER_LINK_LOCKED` with
  `Retry-After`, or close code 4429). The lockout is its own: it counts
  nothing toward the relay token's.
- `browser` calls count toward the 60 `relay_tool` calls a minute of a
  conversation.
- Screenshots: 14 days, 1 GB in all.
