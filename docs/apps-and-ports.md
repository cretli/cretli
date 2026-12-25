# Apps and ports

## Diagnostics

`GET /api/net-env` returns a read-only snapshot of the Cretli host's network
configuration. A Cretli login session is required (401 without authentication).
No administrator privileges are needed for collection. No configuration, firewall
rule, forwarding rule or running application is changed. Suggestions are text
for an operator to review and execute manually.

The server caches the report for 15 seconds and shares it with the exposure runtime. An expired
report is still answered at once and renewed in the background; `?refresh=1` waits for a new one
and re-reads the helper. Concurrent collection requests share the in-flight snapshot. Responses use
`Cache-Control: no-store` because they contain host addresses and process names.
Each external command has a 1500 ms timeout, including Windows interop commands.
A failed or timed-out probe produces a partial report with a reason instead of
failing the request. Sequential probe stages can each consume their timeout.

### Response schema (version 1)

The response is the report object itself:

| Field | Type / meaning |
| --- | --- |
| `schemaVersion` | Integer, currently `1` |
| `collectedAt` | ISO 8601 UTC timestamp |
| `platform` | `linux`, `wsl2`, `windows`, `macos`, or `unknown` |
| `partial` | Boolean; true if any probe failed or is unsupported |
| `reasons` | Array of `{ source, code, description }` strings; e.g. `interop` / `ENOENT` or `ETIMEDOUT` |
| `availability` | Boolean fields: `listeners`, `portproxy`, `wslAddresses`, `wslConfig`, `interop`, `excludedPorts`, `lanProfile`. False also means not applicable on this platform. |
| `networkingMode` | `nat`, `mirrored`, `virtioproxy`, `none`, or null when unknown / not WSL |
| `wslAddresses` | Array of current IP address strings from `hostname -I` |
| `wslConfig` | Null if absent/unreadable/not applicable; otherwise object with optional `networkingMode` (string), `localhostForwarding` and `firewall` (boolean or null for invalid values) |
| `listeners` | Array of `{ address: string, port: number, pid: number or null, command: string or null }` |
| `portproxy` | Array of `{ listenAddress: string, listenPort: number, connectAddress: string, connectPort: number }` |
| `excludedPorts` | WSL2 only: Windows-reserved TCP ranges, `{ start, end, administered }` |
| `lanProfile` | WSL2 only: `{ category, interfaceAlias }` of the Windows network that owns `cretli.lanHost` (`category` is `Public`, `Private` or `DomainAuthenticated`), or null when unknown. Read with `Get-NetConnectionProfile` through `powershell.exe` (8 s bound), cached for 5 minutes and refreshed in the background; a `Public` result is read again after 20 seconds and awaited, so switching the network to Private shows on the next check. |
| `cretli` | `{ lanHost: string or null, bind: string, lanExposed: boolean }`, using the existing LAN host, bind and auth configuration helpers |
| `helper` | WSL2 only: status of the Windows helper, `{ state, installed, version, mode, rules, scriptsCurrent?, outdatedScripts? }`. `state` is `ready` or the failure code that makes Cretli fall back to `manual` (`helper_missing`, `helper_busy`, `server_untrusted`, `no_user_session`, `wsl_interop_broken`, `timeout`, ...). Cached for 30 s. `version` is the helper protocol version (stays 1 across script changes). For an installed helper, `scriptsCurrent` compares the installed scripts (the helper directory next to the client, `C:\ProgramData\Cretli\netd` by default, read through `/mnt/<drive>`) with this checkout, ignoring CRLF and a BOM: `false` lists the differing files in `outdatedScripts` and Settings -> Network asks for a reinstall; `null` means they could not be read. |
| `issues` | Array of `{ code, level, description, command, needsAdmin, needsWslRestart }`; level is `info`, `warning`, or `error`; command is a suggested command/template or null; flags are booleans |

Linux listeners come from `ss -ltnpH`. If ownership is omitted, a best-effort
read of `/proc/net/tcp` and accessible `/proc/<pid>/fd` entries resolves socket
owners. Permissions and process exits can leave `pid` and `command` null. Process command lines and arguments
are not collected.

WSL2 is identified from the Linux kernel release. Its live networking mode comes
from `wslinfo --networking-mode`; `.wslconfig` is reported separately because a
saved setting may not yet be active. The Windows profile path is read once using
`cmd.exe /d /c echo %USERPROFILE%`, converted using `wslpath`, then the optional
`.wslconfig` is read. `netsh.exe interface portproxy show all` supplies forwarding
rules and doubles as the interop check. Missing
interop leaves Linux diagnostics available, with an explicit partial reason.
Native Linux never invokes Windows tools. Windows and macOS hosts are identified,
but listener collection on those hosts is currently unsupported and reported as
partial; they are not mistaken for empty, healthy Linux snapshots.

### Findings and suggestions

- `wsl-interop-broken`: WSL2 cannot execute Windows binaries (`powershell.exe`,
  `netsh.exe`) because the Linux `binfmt_misc` `WSLInterop` handler is missing
  or disabled (common on WSL2 with `systemd=true` after a `binfmt` package
  update). Reinstalling the Windows helper will not fix this; re-register the
  handler in WSL and persist it under `/etc/binfmt.d/WSLInterop.conf` (or
  restart WSL).
- `dead-proxy`: a current local destination has no matching listener. Remove the
  obsolete forwarding rule or start the intended application.
- `stale-wsl-address`: a NAT forwarding destination differs from all current WSL
  addresses. This is a suspected stale rule; it may intentionally target another
  host. Review before removing it.
- `missing-proxy`: an IPv4 wildcard listener in NAT mode has no rule targeting its
  current WSL address. Review a forwarding rule bound to a specific Windows LAN
  address. This is a configuration heuristic, not an end-to-end reachability
  test; external routers, firewalls and other forwarding mechanisms are unknown.
- `lan-profile-public`: the Windows network that owns the LAN host is Public. Every
  firewall rule Cretli creates or suggests is scoped to the Private and Domain profiles,
  so LAN devices are refused on every exposed port, although the rule exists and a probe
  from this machine succeeds. The suggestion (`Set-NetConnectionProfile ... -NetworkCategory
  Private`, elevated) is for a trusted network only; Cretli never widens its rules to Public.
- `loopback-only`: informational finding for `127.0.0.1` / `::1` listeners.
- `unsafe-debug-proxy`: a wildcard Windows forwarding rule exposes a known debug
  source or destination port (9222, 9229, 9230, 5858 or 6006). The suggestion removes that rule. Debug
  ports must remain restricted to loopback; no wildcard forwarding is suggested.
- `recommend-mirrored`: in NAT mode, consider `networkingMode=mirrored` in the
  `[wsl2]` section of `.wslconfig` on supported Windows/WSL versions. The suggested
  Hyper-V commands keep default inbound traffic blocked and add a TCP exception
  for Cretli's default port 3011; adjust that port to your configuration. These
  commands need an administrator PowerShell. `wsl --shutdown` applies the WSL
  setting but stops all distributions and can interrupt Docker workloads.

Unavailable probes suppress findings that need their evidence. Mirrored mode
does not produce NAT missing-rule or migration suggestions. Apart from the network
category, firewall reachability is not tested, and the report does not claim that a
port is reachable from LAN.
For example, fixture addresses `192.0.2.2` (WSL) and `198.51.100.2` (Windows LAN)
are documentation addresses, not values to use on a real host.

## Apps

A workspace can describe its long-running applications in `.cretli/apps.json`
inside the workspace folder. An app is an existing task run plus port metadata;
Cretli does not add a second process manager. It starts and stops only the runs
it started itself for that app.

### File schema

```json
{
  "version": 1,
  "apps": [
    {
      "id": "my-app",
      "name": "My app",
      "start": { "taskLabel": "Serve my-app" },
      "ports": [
        { "port": 5173, "bind": "127.0.0.1", "role": "http", "healthPath": "/" },
        { "port": 8080, "bind": "127.0.0.1", "role": "api", "healthPath": "/healthz" }
      ],
      "exposure": "local",
      "autoStart": true,
      "widget": { "port": 5173, "path": "/widget", "title": "Cost calculator", "height": 420, "permissions": { "tools": [] } },
      "notes": "Example only; replace the ports with your own."
    }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `id` | 1-64 characters (letters, digits, `.`, `_`, `-`), unique in the file |
| `name` | Display name |
| `start` | Exactly one form: `{ "taskLabel": "<label from .vscode/tasks.json>" }`, `{ "command", "args"?, "cwd"?, "env"? }` or `{ "external": true }`. `cwd` is relative to the workspace folder, or an absolute path; at launch its real path must stay inside the workspace folder or one of its Git worktrees (`git worktree list`), so an app can run from a sibling worktree. `..` escapes and symlinks leaving those roots are rejected (`invalid-cwd`). Without `args`, `command` runs through the shell |
| `ports[]` | `{ port (1-65535, unique across all apps), bind (default 127.0.0.1; an IP address, `localhost` or `*`), role: http|api|db|other (default other), healthPath?, expectCommand? }`. `expectCommand` is the process name expected on the port (for example `node`); when another process listens there, `app_status` and the Apps panel show the warning `unexpected-listener`. `port_expose` fills it in for the apps it registers. `healthPath` must start with a single `/` (no whitespace, backslash or `#`). Health probes only connect to loopback (wildcards probe 127.0.0.1 / ::1) or to an address of a local network interface; anything else is skipped |
| `exposure` | `local` (default) or `lan`; the monitor warns when the real bind address contradicts it |
| `autoStart` | Optional. Starts this non-external app once on Cretli boot, in every enabled project and whichever project is selected in the header (see [Autostart](#autostart)); an unexpected exit also raises a notification |
| `widget` | Optional chat widget view, see [Chat widget](#chat-widget). `{ port, path?, title?, height?, permissions? }`: `port` must be one of this app's ports with role `http`; `path` (default `/`) follows the `healthPath` rule and may not contain `.`/`..` segments; `title` 1-120 characters; `height` 80-2000 px; `permissions` is `{ "tools": [tool names] }`. Unknown fields are refused |
| `notes` | Optional free text |

`{ "external": true }` describes an app that something else runs, such as a system nginx.
It needs at least one port. Cretli watches the port and can expose it, but never starts or
stops the app: those routes answer `409 app-external`. Its status is `running` while a
declared port listens, and such a listener has `ownedBy: "external"` instead of `foreign`.

A missing file is an empty registry. A file that is not valid JSON or does not
match the schema never affects the server: the API answers `400` with
`error: "apps-file-invalid"` and an `errors` array of readable messages.

### Chat widget

An app with a `widget` field can be shown inside a chat: the agent calls
`widget_show { type: "app", props: { app_id, view: "embed" } }` (an app without `widget` is
refused with a validation error; `view: "status"` stays the status card). Code:
`lib/chat-widgets/app-proxy.js`, `lib/chat-widgets/types/app.js`,
`app_front/features/chat/widgets/app/`.

- **Never started by showing it.** `widget_show` only reads the status. A stopped app shows its
  state and a Start button the human clicks (the same `POST /api/apps/:id/start` as the Apps
  panel); the tool result says `state` and `canStart`. `app_start` is unchanged.
- **Through the Cretli proxy, not the LAN.** The frame loads `/widget-proxy/<instance>/<path>`
  from Cretli, which forwards only to `127.0.0.1:<widget.port>`. No `port_expose` is needed and
  the app may keep listening on loopback only. WebSocket upgrades (dev-server HMR) pass too.
- **Sandboxed.** The iframe has `sandbox="allow-scripts allow-forms"` and never
  `allow-same-origin`; every proxied response carries a CSP with a `sandbox` directive, so the
  app runs in an opaque origin even when the proxy URL is opened directly. It cannot read Cretli
  cookies, `localStorage` or DOM.
- **Relative URLs only.** The instance id is part of the path, so the widget page must load its
  scripts, styles, `fetch` and WebSocket URLs relative to itself (`./app.js`, not `/app.js`). An
  absolute path resolves against Cretli and is blocked by the CSP; external hosts are blocked too.
- **Session and tokens.** The chat host first opens a sandbox session
  (`POST /api/chat-widgets/:id/sandbox-session`, shared with MCP Apps), then
  `POST /api/chat-widgets/:id/app-proxy` with that session token returns a proxy URL with a
  one-time launch token (60 s). The instance id (256 bits) is bound to that chat and widget, is
  closed when the frame goes away, the widget leaves `live` or after 30 idle minutes.
- **Checks on every request.** The port must still be the `widget.port` of the app and an `http`
  port (else `403 widget_proxy_port_forbidden`); an unknown, expired or foreign token answers
  `401 widget_proxy_token_invalid`; dot segments and encoded slashes answer `400`; a redirect is
  rewritten into the instance or refused (`502 widget_proxy_redirect_blocked`); a response larger
  than the widget `maxHtmlBytes` limit is cut off (`413`), and a chat may hold at most
  `maxActivePerChat` open app widgets (`429`).
- **Headers.** Cretli cookies, `Authorization`, `Origin`, `Referer`, `X-Cretli-*`,
  `X-Forwarded-*` and hop-by-hop headers never reach the app; the app's `Set-Cookie`,
  `Clear-Site-Data`, CSP, framing, CORS and HSTS headers never reach the browser.
- **Bridge.** The app may speak the MCP Apps bridge (`ui/message` puts text into the composer,
  `ui/notifications/size-changed` resizes the frame) and `tools/call` on builtin Cretli tools
  through the shared tool gate (`lib/chat-widgets/custom/tool-gate.js`): only tools listed in
  `widget.permissions.tools` that are `readOnly` in the builtin catalog (mutating tools are
  always refused for apps), and only after the human consented to that exact `widget` entry.
  The consent `{ kind: "app", subject: "widget <workspace> <appId>", hash }` hashes the
  canonical JSON of `{ port, path, permissions }`: any change of the entry (also an agent adding
  a tool) asks again on the next call. The first call without consent answers
  `consent_required` (JSON-RPC `-32004`) and opens a trust card that names the app, its tools
  and warns that the app's own backend can send what it reads out of Cretli. The consent covers
  permissions, not code: rendering the running app needs none ([chat-widgets.md](chat-widgets.md),
  "Tools from widgets").

Denials are written to the widget audit log (`data/chat-widget-audit.jsonl`) as metadata only
(no header values, no bodies). Tests: `tests/apps-widget-schema.test.js`,
`tests/apps-widget-proxy.test.js`, `tests/apps-widget-embed.test.js` and the app widget specs in
`tests/e2e/chat-widgets.spec.js`.

### Runtime state

`data/apps-state.json` (registered as `store.apps-state`) keeps per app the
`appId -> runId` mapping of the active task run, its PID, the last status and an
error history (last 20 entries). The definition file is never written by the
monitor.

### API

All routes require a Cretli login session.

| Route | Purpose |
| --- | --- |
| `GET /api/apps` | Validated definitions of the current workspace |
| `PUT /api/apps` | Replace all definitions (`{ "apps": [...] }`); validated before writing |
| `POST /api/apps` | Append one definition (`{ "app": {...} }`), e.g. accepting a suggestion or orphan. Writes the definition only |
| `DELETE /api/apps/:id` | Remove one definition; `409 app-running` while its run is alive, `409 app-starting` while a start is in flight |
| `GET /api/apps/status` | Cached monitor report (at most 10 s old; a foreign-owned port carries `listener.ancestors: [{ pid, command }]`, the parents a takeover would also end) plus `lanHost` and `network`; `?refresh=1` takes a fresh listener snapshot |
| `GET /api/apps/suggestions` | Read-only proposals (see below) |
| `POST /api/apps/:id/start` | Start as a task run; `409 port-in-use` (with `conflicts`) when a declared port is held by another process; `409 app-already-running` or `409 app-starting` |
| `POST /api/apps/:id/stop` | Stop only the run stored for this app; `409 app-not-running` and nothing stopped when there is none |
| `POST /api/apps/:id/restart` | Stop (if running), wait for exit, start again |
| `POST /api/apps/:id/takeover` | `{ "pids": [...] }`: end the confirmed listener and its confirmed ancestors, then start the app. See [Takeover](#takeover) |

An app whose `start.taskLabel` task declares `dependsOn` runs those tasks in
dependency order and waits for each to exit successfully before starting the app.
Unknown or cyclic task labels return `task-dependency-invalid`; a non-zero
dependency exit returns `task-dependency-failed` with the failing label, and a
dependency that exceeds the wait limit returns `task-dependency-timeout`. While
dependencies run, start and restart return `app-starting`; Stop cancels the wait
and stops its active dependency.

#### Autostart

After every Cretli start, one pass goes through all enabled projects of the project list and
starts their `autoStart` apps one at a time. It runs once the runtime is ready (never while it is
degraded) and the update gate is open (up to ten minutes). The current project comes first, then
the list order. A folder listed in several projects counts once, by its real path. Disabled
projects, disabled folders, and checkouts or worktrees outside the project list are not read.

Each app runs in its own folder and its task run belongs to its own project. A missing folder, a
missing or invalid `apps.json`, `port-in-use` and `app-starting` are logged with the project
folder and do not stop the rest. An external or already running app is not started.

A project that you add to Cretli with `autoStart: true` already in its `apps.json` runs that command
on the next start without a click. Check the file of a repository you did not write, or disable the
project.

Every route takes an optional `?workspaceFolder=`: the Apps panel sends the folder selected in
the header and MCP tools use the chat's folder, so definitions and runs follow the workspace.
Without it the shared current folder applies. A folder that is neither current nor registered
gets `403 workspace-unknown`.

Starts create a normal task run, so the run appears in `GET /api/task-runs` and
can be opened over `/ws-task`. A task run started any other way is never stopped
by `POST /api/apps/:id/stop`, whichever app id is used. The existing
`DELETE /api/task-runs/:runId` route is unchanged.

### Takeover

When an app was started outside Cretli, its port shows as a conflict and Start cannot work. The
panel then offers **Take over**, which ends that process after you confirm it and starts the app
as a normal run. This is the only path where Cretli signals a process it did not start, so it is
limited:

- It needs a Cretli login session and your confirmation of the PIDs shown (listeners and their
  ancestors). Widget and MCP callers get `403`, and no MCP tool can reach it.
- Only listeners on the app's own declared ports qualify, and each, like every ancestor, must run
  from inside the workspace (`/proc/<pid>/cwd`). Otherwise the answer is
  `403 takeover-outside-workspace` with a copyable `killHint`. Cretli never ends its own process.
- The confirmed PIDs must equal exactly what the server recomputes (listeners plus ancestors): a
  missing or an extra PID gives `409 takeover-stale`.
- It sends `SIGTERM` once to each PID, outermost ancestor first and the listener last, and waits
  5 s for the port. It never escalates to `SIGKILL`: a process that holds on gets
  `409 takeover-timeout` with a `killHint`.

The ancestors are the old supervisors, such as `node --watch`, that would restart the listener.
The walk goes up from the listener and stops, excluding the process it stopped at, at the first
parent that runs outside the workspace, is PID 1, is Cretli or one of its ancestors, is a process
Cretli tracks, or is a shell (`/proc/<pid>/comm` is `sh`, `bash`, `dash`, `zsh` or `fish`, a
leading `-` ignored). An unreadable parent or `comm`, a cycle or more than 64 levels also end it.

Known limit: a sibling `tsc --watch` that is not an ancestor of the listener is not ended and keeps
running until you end it.

### Monitoring

A periodic job (`apps_monitor`, on the shared periodic job runner) takes one
`ss -ltnpH` snapshot per tick, reusing the stage-1 parser, and evaluates every
workspace that has state plus the current one. The interval is
`CRETLI_APPS_MONITOR_INTERVAL_MS` (default 5000, minimum 1000), read at boot. The tick skips the
snapshot unless a panel asked for status in the last 30 s or a Cretli-started run is alive.
For each declared port the status reports whether it is listening, the owning
PID and command, whether that PID belongs to the app's own task run (process
tree walk through `/proc`; otherwise `ownedBy: "foreign"`), and for ports with
`healthPath` an HTTP probe (`code`, `latencyMs`, 2 s timeout). State changes are
pushed as `{ "type": "appsChanged" }` frames on the global chat-list WebSocket.
When an app with `autoStart` loses its run unexpectedly, a notification is
published (category `system`, severity `error`).

### Orphans and suggestions

`orphans` in the status report are listening ports not declared by any app:
`port`, `bind`, `pid`, `command` and a `killHint` string such as `kill 1234`.
They are read-only. Cretli has no API or tool that signals such a process;
the hint is text for you to copy. "Add as app" is `POST /api/apps` with a
definition you review.

`GET /api/apps/suggestions` proposes definitions from tasks in
`.vscode/tasks.json`, `package.json` scripts (`dev`, `start`, `serve`, `preview`,
`watch`) and the host side of `ports:` in `docker-compose*.yml` /
`compose*.yaml`. Nothing is written until you add one.

## Exposure

The exposure layer opens a port to the local network (LAN) and keeps a record of
everything it opened. It lives in `lib/port-exposure/` and is exposed through
`GET /api/port-exposures`, `POST /api/port-exposures` (`{ port, reason?, ttlMs?,
owner?, workspaceFolder? }`) and `DELETE /api/port-exposures/:port`. All routes require a Cretli
login session; widget and MCP integration tokens are refused. The same service
layer will back the future MCP tools, so every rule below is enforced on the
server regardless of the caller.

### Backends

The backend is chosen automatically from the `GET /api/net-env` report and can
be overridden with `portExposure.backend` in `data/config.json`.

| Backend | When | What it does |
| --- | --- | --- |
| `wsl-nat` | WSL2, NAT networking | `portproxy v4tov4 0.0.0.0:P -> <WSL IP>:P` plus a firewall rule |
| `wsl-mirrored` | WSL2, mirrored networking | A per-port Hyper-V firewall rule only |
| `linux` | Native Linux | Nothing without an active firewall. With ufw and the [Linux firewall helper](#linux-firewall-helper) the rule is added and removed; otherwise a command is suggested |
| `manual` | Anything else | Returns the ready command |

Changes on Windows are made by an executor: the Windows helper described in
[Windows helper](#windows-helper). Without it (or when it fails) the WSL backends behave like `manual`: the response carries the
commands and the entry stays `pending_manual` until diagnostics (the portproxy
list in the net-env report) confirm the rule, then it becomes `active`.
While a helper error persists, reconcile still checks those diagnostics so an
operator-run fallback can be confirmed. A retry is attempted only when the
helper reports ready; successful retries preserve the entry's owner and expiry.
For NAT, diagnostics confirm the portproxy target matches the current WSL IP;
for mirrored mode, executor diagnostics confirm the per-port firewall rule.

Every firewall rule is TCP, that one port, `-Profile Private,Domain` (never
Public) and `-RemoteAddress LocalSubnet`. For mirrored mode the response also
lists the `DefaultInboundAction Allow` switch under `alternatives`, flagged
`broader: true`, because it opens every port to WSL.

### Linux firewall helper

On native Linux, changing ufw needs root. `sudo bash scripts/linux-firewall/install.sh`
installs `/usr/local/sbin/cretli-fw`, a sudoers rule for your account and turns ufw on
(SSH 22, RDP 3389 and Cretli 3011 stay allowed from private networks). Pass extra private
CIDRs, such as a VPN subnet, as arguments; `--uninstall` removes the helper.

The helper opens or removes one TCP port at a time, for the local subnet and the sources in
`/etc/cretli-fw.conf`, refuses ports of remote access and databases, and deletes only rules
it tagged `cretli:<port>`. **Trade-off:** the sudoers rule lets any process of that account
call it without a password, so consent cards guard Cretli's API, not the account itself.
Docker-published ports bypass ufw and are not covered.

An active share does not confirm that a phone on a routed VPN can reach it.
The Apps panel and status card compare the direct IPv4 peer with the LAN
interface subnet and the helper configuration. This is advisory. Behind a
reverse proxy the peer may be the proxy. The check never adds a source.
For a relative-URL app, the embedded chat view works over the authenticated
Cretli connection without opening the app port to the VPN.

Reinstalling the helper without source arguments preserves the existing source
list. Supplying arguments replaces it. Use a /32 only for a reserved client
address. Close existing shares before removing trusted sources. The helper
reports a port as configured only when every configured source has a matching
rule, so reconciliation can restore a missing VPN rule.

### Ledger

Entries live in `data/port-exposures.json` (`store.port-exposures`):
`{ port, backend, owner, workspace?, createdBy, reason, createdAt, expiresAt, state }` with
`owner` one of `user`, `chat:<id>`, `app:<id>`, `operator:<clientId>` (an external MCP client in
operator mode, see [Agents (MCP)](#agents-mcp)). States: `pending_manual`,
`active`, `drift`, `close_pending`, `closed`. Closed entries are kept (last 100) with `closedAt`,
`closedBy` and `closeReason`, so every close names its actor (`user`,
`chat:<id>`, `system:ttl`, `system:app-stop:<id>`).

`close` and `reconcile` only ever act on rules confirmed by a ledger entry.
Closing a port that is not in the ledger returns `404 not-in-ledger`.

When Cretli cannot remove the rule itself (`manual`, or a WSL backend without the
helper), `DELETE` returns `closeState: "pending_manual"` with the removal commands
and the entry becomes `close_pending`: it stays in the ledger, still subject to
reconcile, and the requesting actor is kept. Reconcile marks it `closed` (recording
that actor) once diagnostics show the portproxy rule is gone. Calling `DELETE`
again refreshes the commands. Backends whose rules diagnostics cannot observe
(`wsl-mirrored`, `linux`) stay `close_pending` until an executor removes the rule.

### Closing and authorization

- The logged-in operator may close any ledger entry.
- An agent context may close only `owner = chat:<its own id>` (`403 close-forbidden` otherwise).
- An external MCP operator may close only `owner = operator:<its own client id>`.
- An entry closes when its TTL elapses and when its owning app (`app:<id>`) stops or exits.
  App ids are unique only within one project, so the Apps panel sends `workspaceFolder` and the entry
  keeps it as `workspace`: stopping an app with the same id in another project leaves the entry open.
  An entry without `workspace` (made before this field existed) closes on any app with that id.
- A close the backend fails (`502 close-failed`, for example a helper error) keeps the entry
  open and managed. The entry records `closeFailures`, `closeFailingSince` and
  `nextCloseAttemptAt`; the TTL sweep retries only once that time has passed, with the delay
  doubling from 30 seconds up to 30 minutes. After five failures in a row the user gets one
  notification (`port-close-stuck`) that the rule may still be open. A close requested by the
  operator or an agent ignores the backoff. Any successful close, or a manual
  `close_pending`, ends the streak.

### Reconcile

Run at boot and every 30 seconds (`CRETLI_PORT_EXPOSURE_RECONCILE_INTERVAL_MS`,
minimum 5000). After a WSL IP change the portproxy rules of ledger entries are
rewritten; a missing rule is recreated, or the entry becomes `drift` when no
executor is available. Rules that are not in the ledger (manual, from
`scripts/wsl-port-forward.ps1`) are listed under `foreign` with a suggestion.
The Apps panel and `port_status` treat a foreign rule on a listening port as exposed: they show
the LAN URL and mark it as exposed outside Cretli (`exposedOutsideCretli`), without any close action.
A foreign `0.0.0.0` rule on a denylisted port also carries
`warning: "foreign-denylisted-port"` and the removal command. Cretli never
removes it.

### Hard blocks

| Code | HTTP | Meaning |
| --- | --- | --- |
| `port-invalid` | 400 | Not an integer in 1-65535 |
| `port-denylisted` | 403 | Port is on the denylist (default 9222, 9229, 9230, 5858, 5037, 2375, 2376) |
| `port-out-of-range` | 403 | Outside the allowed range (default 3000-9999) |
| `port-loopback-only` | 409 | The app listens only on 127.0.0.1; change its bind address |
| `port-reserved-windows` | 409 | WSL2 only: the port is in a range Windows reserved (Hyper-V/WinNAT, `netsh int ipv4 show excludedportrange protocol=tcp`). A portproxy rule there is accepted, but Windows never listens, so the LAN gets a connection refusal. The answer carries `reservedRange` and `suggestedPort` |

### LAN reachability probe (WSL2)

A written rule is not proof that the LAN link works. After a WSL2 exposure (`wsl-nat`,
`wsl-mirrored`) becomes `active`, Cretli opens a TCP connection to `<lanHost>:<port>` (up to three
attempts, 500 ms apart) and stores the result on the ledger entry as
`reachability: { state: reachable | unreachable | unknown, checkedAt, error? }`. The periodic
reconcile pass and every `port_status` call probe again. While the state is `unreachable`,
`port_expose` and `port_status` return no `lanUrl` and report `lanReason: "lan-unreachable"`, so an
agent never hands out a dead link. The state is `unknown` (never `unreachable`) when there is no
known LAN host (`error: "lan-host-unknown"`) or when nothing listens on the port inside WSL
(`error: "not-listening"`): a refusal then says nothing about Windows. The probe starts on this
machine, so the Windows inbound firewall never filters it: when the report's `lanProfile` is
`Public`, a successful connection is recorded as `unreachable` with `error: "network-profile-public"`,
and `port_expose` / `port_status` answer `lanReason: "lan-profile-public"` with `lanFixCommand`
(also for a rule made outside Cretli). The ledger is written only
when the outcome changes, so `checkedAt` is when the current outcome was first seen, and an entry
that leaves `active` drops its result. Both tools also report `expiresInMinutes`.

### Policy

The optional `portExposure` block in `data/config.json`:

```json
{ "portExposure": { "range": { "min": 3000, "max": 9999 }, "denylist": [4500],
  "defaultTtlMs": 28800000, "maxTtlMs": 604800000, "agentMode": "ask", "backend": "auto" } }
```

`denylist` extends the built-in list; the defaults cannot be removed. A
requested TTL above `maxTtlMs` is clamped. `agentMode`: `ask` (default; agents
get `403 agent-approval-required` and an operator decides), `allow_in_range`
(agents may expose in-range ports they own), `never`.

### Manual fallback script

`scripts/wsl-port-forward.ps1` (and the `.bat` wrapper) remains a manual
fallback. Its firewall rule is limited to `profile=private,domain
remoteip=localsubnet`, and it refuses the denylisted debug ports.

## Windows helper

`cretli-netd` is an optional elevated helper that lets the `wsl-nat` and
`wsl-mirrored` backends change Windows rules without a manual PowerShell
session, and repairs them when the WSL address changes. Any helper failure
(timeout, not installed, `helper_busy`, `server_untrusted`, `no_user_session`, a
validation error) makes the backend fall back to `manual`: the response carries
the commands and the entry stays `pending_manual`. Its status is reported as
`helper` in `GET /api/net-env`.

Sources are in `scripts/windows/`: `cretli-netd.ps1` (server),
`cretli-netctl.ps1` (client), `install-cretli-netd.ps1` and the shared
`cretli-netd-common.ps1`. `lib/port-exposure/netd-client.js` is the adapter and
`netd-protocol.js` mirrors the pure rules for tests.

### Install from the UI

Settings -> Connection -> Network has a helper card with **Install**, **Reinstall** and
**Uninstall** (WSL2 only; on native Linux the card reads "not applicable").

| Route | Purpose |
| --- | --- |
| `GET /api/net-env/netd/install-info` | Dialog data: the command Cretli runs and the SHA-256 of `install-cretli-netd.ps1` |
| `POST /api/net-env/netd/install` | Install, or reinstall with `?reinstall=1` |
| `POST /api/net-env/netd/uninstall` | Remove the helper and the rules it created |

The routes need a login session and the usual CSRF header; widget and MCP tokens are
refused. The request body is ignored: the client chooses only the route, never a
path, user, distribution or argument.

Cretli copies `scripts/windows/*` (scripts and `cretli-netd-rule-spec.json`) to a random
directory in the Windows `%TEMP%` (it does not run scripts from `\\wsl.localhost`), then runs
`powershell.exe -NoProfile -NonInteractive -Command "$p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -ArgumentList ...; exit $p.ExitCode"`.
The argument list is built on the server from a fixed allow list
(`-NoProfile -ExecutionPolicy Bypass -File <staging>\install-cretli-netd.ps1 -Pause -Yes` plus
`-Reinstall` or `-Uninstall`). The UAC prompt appears on the Windows desktop; when the UI is
open remotely the dialog warns that it must be approved on that PC.

Outcome states in the response (`state`): `success`; `cancelled` (exit code 1223 or
"canceled by the user", i.e. UAC declined); `failed` (any other error, `message` holds
the reason the installer wrote to `install-error.log` in the staging directory, or the
last log line; a 5 minute timeout also gives `failed`); `busy` (HTTP 409, one run
at a time); `unsupported` (HTTP 409, not WSL2). The staging directory is removed afterwards.

**Progress.** The elevated window prints each step with a time stamp (`[08:30:01] (+3s) ...`),
keeps itself open for 15 s after success and 120 s after a failure (`-Pause`; any key closes it),
and appends the same lines to `install-progress.log` in the staging directory. While a run is in
flight the Network settings card polls `GET /api/net-env/netd/install-progress` (no input; returns
`{ installing, lines }` with the last 30 lines) and shows them under the "waiting" message.

**Threat model.** The scripts come from this checkout, which the WSL user can write, so
installing from the UI trusts them exactly as much as running them by hand as
administrator. UAC shows only "Windows PowerShell", not the script, so the dialog shows
the installer SHA-256 and the full command for comparison, plus a copyable manual
alternative. The endpoint never elevates by itself: without a click on the UAC prompt
nothing happens. A process that can already call the authenticated API as the operator
can only make Windows show that prompt.

### Manual verification on Windows

1. On the Windows PC open Settings -> Connection -> Network and press **Install**; confirm the dialog.
2. UAC appears; approve it. The card changes to "Running".
3. Repeat and decline UAC: the card shows "Cancelled".

### Processes and channel

- **Server:** a Scheduled Task running as `SYSTEM`, started at boot and at logon of
  the configured user, restarted 3 times at 1 minute intervals.
- **Client:** a short unprivileged process Cretli starts through WSL interop:
  `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File C:\ProgramData\Cretli\netd\cretli-netctl.ps1 -Op <op> [-Port <n>]`
  (override the path with `CRETLI_NETD_CLIENT_PATH`). It validates its arguments,
  builds the JSON itself and prints one JSON line.
- **No network.** The only channel is the named pipe `\\.\pipe\cretli-netd`
  (remote clients rejected). In NAT mode WSL cannot reach the Windows loopback,
  and a listener on the vEthernet adapter would open the network.

### Protocol

One request per connection: a UTF-8 JSON line of at most 4 KiB, answered by one
line, then disconnect. Request `{ v: 1, id, op, port? }` with `op` one of `status`,
`list`, `expose`, `close`, `reconcile`; `port` only for `expose` and `close`. Any
other field (including an address) is an error. Response `{ v: 1, id, ok, code?, data? }`.
The pipe is a byte stream (`PIPE_TYPE_BYTE | PIPE_READMODE_BYTE`), single instance;
the client never changes the handle state. A busy pipe makes the client wait
(`WaitNamedPipe`) inside its 5 s connect budget, then answer `helper_busy`.
Timeouts: server read 5 s, client connect 5 s and response 30 s, Cretli 45 s.

Error codes: `too_large`, `bad_json`, `unknown_field`, `bad_request`, `bad_version`,
`unknown_op`, `bad_port`, `port_denylisted`, `port_out_of_range`, `client_untrusted`,
`not_in_state`, `port_in_use_foreign`, `no_user_session`, `wsl_unavailable`, `rate_limited`, `read_timeout`,
`internal`; client-side: `helper_unavailable`, `helper_busy`, `server_untrusted`,
`response_timeout`.

### Install

Run `install-cretli-netd.ps1` from an elevated PowerShell. It copies the scripts and
`config.json` (port range, denylist, user SID, WSL distribution, networking mode) to
`%ProgramData%\Cretli\netd`, writable only by Administrators and SYSTEM, and registers
the task. The trusted user is the owner of `explorer.exe` (the signed-in desktop
user, not the account that elevated); the installer shows it and asks for
confirmation. `-User DOMAIN\name` overrides it (also confirmed), `-Distro` selects the
distribution, `-Reinstall` replaces an existing install (the state is kept),
`-Uninstall` removes the task, the directory and **only the objects recorded in
`state.json`, and only while they still match the record** (see Operations); other
"Cretli" rules, such as the `Cretli <port>` ones from `scripts/wsl-port-forward.ps1`,
stay and are listed.
Changing the trusted user needs `-Reinstall`; there is no shared secret in `data/`.

### Operations

- A closed list of operations. `netsh` and firewall cmdlet arguments are built only
  from the validated integer port. The range and the denylist are enforced here too,
  independent of the Cretli server; the built-in denylist cannot be configured away.
- The target address comes from `wsl.exe -d <distro> hostname -I` run in the user's
  session (`CreateProcessAsUser`), never from a client. `wsl.exe` started this way
  sometimes stalls on its vsock, so it is tried twice (6 s, then 9 s). When both fail,
  the connect address `state.json` already records is reused, but only while it lies in
  the IPv4 subnet of a `vEthernet (WSL...)` adapter (audited as `fallback_known_target`);
  otherwise the answer stays `wsl_unavailable`. The reply carries the `targetIp` the helper
  used, and Cretli compares it with the WSL address it sees itself: a different one (a remembered
  target after WSL got a new address) keeps the entry out of `active` with `lastError:
  "wsl-ip-mismatch"`, and reconcile retries it. Any session of the configured
  user counts: the console, RDP, or one left disconnected. With that user not signed
  in the rules stay in place, and `expose` and `reconcile` answer `no_user_session`. Reconcile
  runs at logon (checked every 5 s until a session exists), then every 60 s.
- **Ownership is proven by the ledger.** For each exposed port `state.json` records
  the portproxy endpoint (`0.0.0.0`, connect address and port) and the exact
  firewall rule `Name` (unique per rule, `Cretli-netd-<port>-<id>`; the Hyper-V rule
  name in mirrored mode). `expose` first checks the port: a portproxy on
  `0.0.0.0:<port>` that the ledger does not record with the same values, or a firewall
  rule with the display name `Cretli netd <port>` whose `Name` the ledger does not
  record, is foreign and `expose` answers `port_in_use_foreign` without changing
  anything. `close`, `reconcile` and `-Uninstall` remove or rewrite only recorded
  objects, and a portproxy only while its current values still equal the record;
  otherwise it is left in place (`close` reports it in `data.kept`, reconcile skips
  it and audits `port_in_use_foreign`).
  A recorded firewall rule (Hyper-V rule included) is removed or replaced only while its
  live spec matches the complete rule spec in `scripts/windows/cretli-netd-rule-spec.json`
  and its identity token matches `state.json`. Standard rules carry the token in
  `Description`; Hyper-V rules carry it in their unique `Name`, because the Hyper-V
  rule object has no `Description` property. The standard rule spec includes
  interface, edge traversal, application, service and policy-store conditions; a rule
  under the same name with a different spec is foreign: `expose` answers
  `port_in_use_foreign`, `close` and `-Uninstall` leave it (`data.kept` / listed), and
  reconcile skips it.
- Firewall rules: TCP, the port, `-Profile Private,Domain` (never Public),
  `-RemoteAddress LocalSubnet`; the same for the Hyper-V rule in mirrored mode.
- Audit: `%ProgramData%\Cretli\netd\audit.log`, rotated at 256 KiB, plus a rate
  limit of 60 requests per minute. An unexpected exception answers the bare code
  `internal`; its audit line adds the exception type, script line and a clipped message.

### Threat model

The helper is an elevated process that accepts instructions, so the pipe is the
attack surface.

- **Who may talk to the server.** The pipe DACL gives SYSTEM full control, the
  configured user exactly `0x00120083` (`FILE_READ_DATA | FILE_WRITE_DATA |
  FILE_READ_ATTRIBUTES | READ_CONTROL | SYNCHRONIZE`; no `FILE_APPEND_DATA`, which is
  `FILE_CREATE_PIPE_INSTANCE`, no `WRITE_DAC`, no `WRITE_OWNER`, no generic bits), and
  denies `NETWORK`. Everyone and Users get nothing. The owner is set to SYSTEM
  explicitly. `FILE_FLAG_FIRST_PIPE_INSTANCE`, `nMaxInstances = 1` and
  `PIPE_REJECT_REMOTE_CLIENTS` mean nobody can add a competing instance while the
  helper runs. The server also checks the client process token against the
  configured SID (`client_untrusted`). Another local account is stopped by the DACL.
- **Who the client talks to.** Before sending anything the client reads the owner of
  the pipe object from the same handle it will write to (`GetSecurityInfo`), which
  must be `S-1-5-18` or `S-1-5-32-544`; an ordinary user cannot create an object
  with such an owner. That is the trust boundary. Accepting an Administrators-owned pipe assumes a
  trusted local administrator; a local administrator (or `SYSTEM`) attacker is outside
  the threat model. The server image
  (`...\System32\WindowsPowerShell\v1.0\powershell.exe`) is checked as an extra
  hint only: it cannot tell this helper from another PowerShell running as SYSTEM, and an
  ordinary user usually may not open a SYSTEM process, so an unreadable image is ignored
  while a readable one that differs is refused.
  A failed owner read or any mismatch is `server_untrusted` and nothing is sent. The client
  opens the pipe with identification-level impersonation only.
- **Residual risk.** Anyone who is already an administrator or SYSTEM can impersonate
  the helper or edit its files; that is outside the model. A process running as the
  trusted user can ask the helper to expose a port in the configured range that is not
  denylisted, nothing more: no commands, addresses or ports outside the policy.
  If the trusted user changes, reinstall.
- **Blast radius of a request.** One TCP port, Private and Domain profiles, local
  subnet only, forwarded to the WSL address the helper discovered itself.

### Manual verification on Windows

CI cannot run the pipe, `netsh` or the Scheduled Task, so closing this stage needs a
manual run on a Windows machine with WSL2 and a record of the result.

1. **Install and confirm.** Run `install-cretli-netd.ps1` elevated; check that it names the signed-in user and waits for `yes`.
2. **ACLs.** `Get-Acl "$env:ProgramData\Cretli\netd" | Format-List` shows write only for Administrators and SYSTEM. For the pipe use `accesschk.exe -lq \\.\pipe\cretli-netd` (Sysinternals) or `[System.IO.Directory]::GetFiles('\\.\pipe\')` plus `Get-Acl \\.\pipe\cretli-netd`: the owner is `NT AUTHORITY\SYSTEM`, the user has the read/write mask above, NETWORK is denied.
3. **Status, expose, phone.** As an ordinary user run `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:ProgramData\Cretli\netd\cretli-netctl.ps1" -Op status` (one JSON line, `ok: true`). Expose an in-range port from the Network panel and open `http://<pc-lan-ip>:<port>` from a phone on the same Wi-Fi.
   After exposure, run `Get-NetFirewallRule -Name 'Cretli netd <port>' | Format-List PolicyStoreSource,PolicyStoreSourceType,EdgeTraversalPolicy` (use the recorded rule name if it differs from the display name). Confirm `PolicyStoreSource` is `PersistentStore`, `PolicyStoreSourceType` is `Local`, and close/reconcile recognise the rule as owned.
4. **WSL restart.** `wsl --shutdown`, start WSL and the app again; within about a minute the rule follows the new WSL address and the phone connects again.
5. **Another account.** Run the client from a different local account: `client_untrusted`.
6. **Helper stopped.** `Stop-ScheduledTask 'Cretli netd'`, then, as the ordinary user, create a pipe named `cretli-netd` yourself (for example with `New-Object System.IO.Pipes.NamedPipeServerStream('cretli-netd')`) and run the client: `server_untrusted`, and the pipe received no request.
7. **Second instance.** With the helper running, creating `\\.\pipe\cretli-netd` again fails with access denied.
8. **Logout.** Sign out: the rules stay. Trigger `-Op expose -Port <port>` through the task: `no_user_session`. Signed in over RDP instead of the console, expose works.
9. **Uninstall and foreign objects.** Create a foreign rule (`New-NetFirewallRule -DisplayName "Cretli 3011" ...`) and a foreign proxy (`netsh interface portproxy add v4tov4 listenport=4100 listenaddress=0.0.0.0 connectport=4100 connectaddress=127.0.0.1`). Expose port 4100 from Cretli: `port_in_use_foreign`, the proxy is untouched. Then run `install-cretli-netd.ps1 -Uninstall`: the helper's own rules are gone, the foreign rule is listed and still present, and so is the foreign proxy. Also check that `wsl.exe hostname -I` resolves (expose does not return `wsl_unavailable`) with a signed-in user.

Record the Windows build, the WSL version and the result of each step in the review.

## Agents (MCP)

Agents manage apps and ports through the builtin Cretli MCP tools
(`lib/mcp/builtin/apps-tools.js`) instead of `netsh` or PowerShell. They call the
same services as the REST routes, so policy, hard blocks and ownership are the same.

| Tool | Mode | What it does |
| --- | --- | --- |
| `app_list` | read | App definitions from `.cretli/apps.json`. |
| `app_status` | read | Live state, port listeners, health and orphans; optional `id`, `refresh`. |
| `app_start` / `app_stop` | agent mode | Start or stop a registry app (Cretli task runs only). There is no tool that ends a foreign process; [takeover](#takeover) is panel-only. |
| `port_status { port }` | read | Listening, bind, exposure (owner, state, expiry), local and LAN URL, and `blockCode` if it cannot be exposed. Call it before quoting a LAN URL. |
| `port_expose { port, ttl_ms?, reason?, register_app? }` | agent mode | Exposes the port, owned by `chat:<id>`. A port no app declares is added to the chat workspace's `.cretli/apps.json` as an external LAN app (`register_app: false` skips it). |
| `port_close { port }` | agent mode | Closes an exposure; only exposures owned by the calling chat. |
| `net_env` | read | Short summary of the diagnostics report. |

Refusals are returned as errors with a stable code in `structuredContent.error`:
`port-denylisted`, `port-out-of-range`, `port-loopback-only` (the app listens only on
`127.0.0.1`), `expose-denied-policy` (policy `never`), `expose-denied-user`,
`expose-consent-timeout`, `consent-limit`, `close-forbidden` (not your exposure),
`not-in-ledger`, `already-exposed` (a live exposure owned by someone else; the
result carries its `exposure` owner, state and expiry).

An open ledger entry that no longer serves anyone does not block the port: an
entry past its TTL (for example because its close failed and the sweep keeps
retrying) or in `drift` is superseded by a new `port_expose`. The old entry is
kept in the history with `closeReason: "superseded"` and the result carries
`superseded`. A live entry and a `close_pending` one are never taken over.

### Consent for `port_expose`

The exposure policy `agentMode` decides: `allow_in_range` exposes without asking,
`never` refuses, `ask` shows a card in the chat:

1. The first call creates a card keyed by `(chatId, port)`; repeated calls join it.
   A chat can hold at most 5 cards (`consent-limit`). Hard blocks are checked first,
   so the user is never asked about a denylisted or loopback-only port.
2. The tool waits about 20 seconds, then answers `consent-pending` (HTTP-like 409,
   `retry: true`). The card stays until it expires after 10 minutes.
3. **Allow once** wakes a waiting call, or leaves a one-shot grant for `(chatId, port)`
   that the next `port_expose` spends exactly once. Consent is never persistent and the
   service re-checks the hard blocks when the grant is spent. **Deny** gives
   `expose-denied-user`; silence gives `expose-consent-timeout`.
4. Archiving a chat denies its cards and closes the exposures it owns; stopping an
   app or the TTL closes them as before.

**External MCP operator.** A client in `operator` mode (docs/mcp/SETUP.md) has no calling
chat. The host marks its session (never the tool arguments), so `port_expose`, `port_close`
and `port_status` work for it with the owner `operator:<clientId>` and the same policy, hard
blocks, TTL, card limit and one-shot grant. Its card is keyed `operator:<clientId>`, shown at
the top of the **Apps** panel (naming the client) and announced by a `system` notification
that links there; `port_close` closes only that client's exposures. Ledger `createdBy` /
`closedBy` record `operator:<clientId>`.

In a chat the card is the shared `consent` chat widget inside the chat history
([chat-widgets.md](chat-widgets.md#consent-widget)): when the registry creates a chat card the
server stores a server-only widget instance (`{ kind: 'port_expose', consent_id }`) and appends a
`meta/chatWidget` history record, so the card appears in the stream while the tool waits, scrolls
with the conversation and stays there after the answer or the timeout with the server-recorded
outcome (`resolution`: decision, port, time), also after a reload. Nothing is docked above the
send bar any more; a light "pending actions" shortcut there scrolls to a live card that is out of
view. Operator cards (`operator:*`) have no chat and stay in the Apps panel (`cr-expose-consent`).

Routes (login session required, `401` without it): `GET /api/port-exposures/consent?chatId=`
lists the pending cards (also after a reconnect; `?scope=operator` lists the operator cards) and
`POST /api/port-exposures/consent/:id` with `{ chatId, decision: "once" | "deny" }`
answers one (`404` for an unknown id); the chat widget answers through this same route. The live
frame is `portExposeConsentChanged` (the Apps panel listens to it for operator cards); the chat
widget follows `chatWidgetChanged`.
The registry is `lib/port-exposure/expose-consent.js`; it mirrors the Browser
navigation consent but shares no code with it.

## UI

The **Apps** panel (`app_front/features/apps/`) lists the apps from `.cretli/apps.json` with
status, port state, PID and uptime, start/stop/restart, exposure with a TTL, copyable
local and LAN URLs, an optional QR code (rendered by an external image service only
after you press the button) and a link to the app's task console. "Other listening
ports" are read-only: they offer "Add as app" and a copyable `kill <pid>` hint, never a
button that ends a process. The only such button is **Take over**, on an app whose own port is
held by another process. Settings -> Connection -> Network shows the report, the
suggestions (a "Repair" button appears only for dead or stale rules that are in the
ledger and only while the helper runs), the helper card and the exposure policy
(`GET`/`PUT /api/port-exposures/policy`, values are clamped server-side).

Device measurement scripts use a private loopback CDP proxy and separate consent,
not a LAN port exposure. See [Devices: security and runs](devices.md#security-trust-model).
