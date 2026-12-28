# MCP servers

Settings → **MCP servers** registers MCP servers once, on the relay, for the sessions of that relay.
A session never gets a server's own address or credential: it reaches the server through the
relay's MCP gateway, with a token bound to that session, and the gateway adds the credential.
[Providers](providers.md#tool-selection-per-provider) says which providers are wired and how a
session's server is switched on and off; this page covers the servers themselves.

- [Kinds of server](#kinds-of-server)
- [Test and accept the tools](#test-and-accept-the-tools)
- [Local servers (stdio)](#local-servers-stdio)
- [npm packages](#npm-packages)
- [Legacy SSE servers](#legacy-sse-servers)
- [Pipelines](#pipelines)
- [Agents managing servers](#agents-managing-servers)

## Kinds of server

The form's **Transport** picks one of three:

| Transport | What the relay does |
| --------- | ------------------- |
| **HTTP** | Talks to a remote server over Streamable HTTP. |
| **SSE (legacy)** | Talks to a remote server of the older MCP transport (2024-11-05): one event stream, requests posted beside it. |
| **Local command (stdio)** | Starts a program on the relay's machine and talks to it on stdin and stdout. The program is a command you installed, or an npm package the relay installs. |

A remote server (HTTP or SSE) takes a **URL**. `https://` is the rule; **Allow http://** accepts a
plain `http://` URL only for a loopback or private address. **Auth** takes a relay secret, the header
it goes in and its scheme (**Bearer** or **Raw**); **Extra headers** add more, but `Authorization`
only as a secret. Secrets stay in the relay's secret store; the form and the server list show their
names, never their values.

Every server, whatever its transport, has **Advanced** limits: **Timeout (s)**, 5 to 600 (120 by
default), and **Max result (KiB)**, 1 to 2048 (256 by default). Every text a server returns reaches
the agent fenced as untrusted data.

## Test and accept the tools

A server's tools reach no session until you have looked at them and accepted them:

1. Press **Test** on the server's row. The relay connects, lists the server's tools and opens the
   tools panel: the answer time and MCP version, then each tool with its title, description,
   parameters (name, type, whether required) and hints. Tools OAR hides whatever you accept are
   listed under **Hidden by OAR** with the reason (`name too long`, `duplicate`, `too many tools`,
   `schema too large`, `schema too deep`, `invisible characters`). A failed Test shows the error and, for a local server, the last lines it
   wrote on stderr.
2. Press **Accept tools**. This accepts the tool set exactly as the panel shows it. If the server
   changed its tools after you pressed Test, the relay refuses with "The server's tools changed
   since you looked; look at them again." Press **Test** again.
3. Switch the server on. Until its tools are accepted, switching on is refused: "Test the server and
   accept its tools before you switch it on."

OAR keeps what you accepted for each tool: its name, title, description, parameters, input schema
and hints. When the server later lists a tool that is new, or one whose title, description, input
schema or hints changed, that tool stays hidden from every session until you accept it again; the
server's other tools keep working. A call to a hidden tool is answered "Tool X of MCP server Y is new
or changed since the owner accepted its tools; it stays hidden until they accept it in Settings →
MCP servers." A tool the server stopped listing is gone for sessions too.

OAR removes invisible characters (control characters except tab and newline, zero-width characters including ZWJ and ZWNJ, bidi
controls, tag characters and every other default-ignorable code point) from tool titles,
descriptions and every input-schema key and string before it hashes, shows or passes them on. This
can change emoji sequences and the spelling of some scripts (Persian, for example), which is
accepted for tool metadata. A tool is hidden (`invisible characters`) only when two keys of one
schema object become the same after this removal. A tool whose input schema is nested deeper than
32 levels is hidden (`schema too deep`) and cannot be accepted.

The row's health line says what is waiting: **Tools not seen yet: Test and accept them**, **Tools not
accepted yet** or **Tools changed: accept them again**. The panel then shows what changed since you
accepted (new, changed, gone), with the earlier text on a **Before:** line, so you accept a change
knowingly. Pointing a server elsewhere (another URL, command, package or version) forgets what was
accepted: switch it off first, edit it, then **Test**, **Accept tools** and switch it on again.

An agent can see the state as well: `read_session` gives such a server the reason
`tools_unaccepted` (see [Agents working together](agents-together.md)).

## Local servers (stdio)

**Runs: A command on this machine** starts a program you installed yourself.

- **Command** is an absolute path, such as `/usr/local/bin/example-mcp`. `npx`, `uvx` and other
  package runners are refused: pick **An npm package** instead, or install the server and give its
  path.
- **Arguments**, one per line: at most 64, each at most 4096 characters. No shell reads them, so
  quotes and `$` are passed as written.
- **Folder**: **The session's folder** (the default) or **A fixed folder** with its path, such as
  `/srv/data`. A session without a folder cannot start a server that uses the session's folder;
  give it a fixed one.
- **Environment**: up to 64 variables, each **Text** or **Secret** (a relay secret, set into the
  variable when the program starts). Names must be valid variable names.

The program starts with a small environment: `PATH`, `HOME` and `LANG` (on Windows also what a
program needs there to start, such as the user and domain name), plus the variables you gave it.
Nothing else of the relay's environment reaches it, so a relay token or a provider key does not
leak into a server by accident.

On Windows no shell is used either. The command must be an `.exe`, a `.com`, a node script (it runs
with the relay's own Node) or an npm `.cmd` shim of a node script (the script it points to runs).
Other `.cmd` and `.bat` files would need `cmd.exe` and are refused.

What you accept is the server's settings, not the files they point to. If an agent can write to the
command or to the folder it runs in (the session's folder, for example), the server runs whatever
those files are at the time, with the secrets you gave it; a later change to them does not make the
server wait for you again.

How it runs:

- Each session gets its own process of the server, started at the session's first call to it, in
  the session's folder or the fixed one.
- What the program writes on stderr goes to the server's log, with secret values taken out.
  `GET /api/settings/mcp-servers/<name>/logs` returns the last lines.
- A process that ends is started again after 1 s, then 5 s, then 30 s. After a fourth end in a row
  the server stays down for that session until you edit or **Test** it.
- Setting one of its secrets again restarts the process once no call is in flight.
- When a session's gateway session closes, or the relay stops, the process and every process it
  started are ended.

## npm packages

**Runs: An npm package** runs a server published on npm without a package runner.

- **Package** and **Version**: the version must be exact, such as `1.4.2`; a range is refused,
  since it would fetch another version some day.
- Press **Install**. The relay installs the package once, into `mcp-packages/<name>@<version>/` in
  its data folder: with install scripts off, with its own npm settings, and nothing global. It keeps
  the install only if the integrity matches and every package in the tree came from the registry as
  a tarball; a dependency from git, a file, a link or another URL is refused.
- The package card shows what was installed: the name and version, its integrity, the publisher,
  the install scripts that were skipped (or that it has none), the repository link, and a **Checked**
  note, what an agent that read the package found, when one was left. Read it, then press **Confirm
  package**. If the install changed in between, the relay refuses with "The package changed since
  you looked; look at it again."
- Switching on is refused until the package is installed and confirmed: "Install the package and
  confirm it before you switch the server on." Its tools still need **Test** and **Accept tools**.
- The package's own program runs with the relay's Node; it must lie inside the package's folder.
  Nothing is fetched when a session starts the server.
- Another version is another package: it is installed and confirmed again, and its tools accepted
  again. **Install again** repeats the install of the same version.

`read_session` gives a server whose package is not confirmed the reason `package_unchecked`.

## Legacy SSE servers

Pick **SSE (legacy)** for a server that speaks only the older transport.

- The relay opens the event stream at the server's first call in a session. The stream's first
  event names where requests go; that address must be on the URL's own origin, without a user name
  or password in it, so the credential never goes to another host. Redirects are not followed,
  neither on the stream nor on a request.
- Answers come back on the stream. An event larger than four times the server's **Max result**
  (and at least 64 KiB) ends the stream; a stream that ends or breaks fails the calls waiting on it, and the next call opens a new
  stream.
- The credential is read again for every request, so a secret you set again applies at once.
- An idle session's stream closes after 10 minutes.

## Pipelines

A pipeline step gets only the MCP servers its executor names in `executor.mcp`, and only servers
whose **Pipelines may use this server** box is ticked. The same acceptance applies: a step sees no
tool you have not accepted. See [Pipelines](pipelines.md#executors).

## Agents managing servers

With **Agents may manage MCP servers** on (Settings → **MCP servers**, off by default), this relay's
sessions can list, add, test, accept, switch on, edit and delete servers through relay_tool, with
the same checks as yours; local (stdio) servers need **Agents may add local (stdio) servers** as
well. Each change leaves a notice in your Inbox. Agents can store secrets (`set_secret`) but never
read them back. A server an agent points at a secret you made makes no connection until you
**Accept** it on its row. See
[Agents managing MCP servers](security.md#agents-managing-mcp-servers) and
[A server that waits for you](security.md#a-server-that-waits-for-you).
