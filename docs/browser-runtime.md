# Browser runtime: Docker, limited egress, Termux

The Cretli Browser is **server-side headless Chromium** driven through Playwright
(`lib/browser/`), which the UI mirrors in the chat **Browser** panel and agents drive
with the `browser_*` tools. Because Chromium is a separate native binary with its own
sandbox requirements, it is the one Cretli feature whose availability depends on the
host you deploy on.

All availability questions have exactly one source of truth:
`lib/browser/runtime-detect.js` → `detectBrowserRuntime()`. Detection is **lazy and
non-fatal**: a missing package, a missing binary, a locked-down network configuration
or an unsupported host yields a controlled status instead of a crash. The server always
boots and every other feature keeps working; only the Browser is off.

## Required runtime dependencies

| Layer | Package / binary | Install path |
|-------|------------------|--------------|
| Node driver | `playwright-core` (a **required** dependency in `package.json`) | comes with `npm install` / `npm ci` |
| Browser binary | Chromium | **never** installed by `npm ci` |

`playwright-core` has no post-install browser download, so a green `npm ci` does **not**
mean the Browser works. `@playwright/test` is a devDependency for the Playwright e2e
suites only and is never on the server path.

After the driver loads, the binary is resolved in this order:

1. Playwright's own download — `playwright.chromium.executablePath()`.
2. `CRETLI_BROWSER_EXECUTABLE_PATH`, if set and the file exists (operator pin — wins
   over the automatic probes below).
3. System packages, first hit of `SYSTEM_CHROMIUM_CANDIDATES`:
   `/usr/bin/chromium`, `/usr/bin/chromium-browser`, `/usr/bin/google-chrome`,
   `/usr/bin/google-chrome-stable`, `/opt/google/chrome/chrome`.

When step 2 or 3 succeeds, `detectBrowserRuntime()` returns `available` with
`reason: "Using a system Chromium binary (Playwright download is missing)."` and
`usingSystemChromium: true`. A distro Chromium often lags far behind the security fixes
in Playwright's own build: when its `--version` major is older than the Chromium listed
in `playwright-core/browsers.json`, detection also sets `staleWarning`
(`System Chromium <N> is older than Chromium <M> expected by playwright-core and may
miss security fixes. Run: npx playwright install chromium`), appends it to `reason`
and logs it at boot. That object is stored as `driverStatus` at boot.
**`GET /api/browser/status` does not expose `usingSystemChromium`**, and while a live
driver is present `BrowserSessionManager.getRuntimeStatus()` sets `reason` to `'ok'`, so
HTTP consumers never see the fallback sentence. Over HTTP the practical hint is
`runtime.executablePath` pointing at a system candidate (for example `/usr/bin/chromium`)
rather than a Playwright cache path.

### Environment variables this document covers

| Variable | Values / default | Effect on availability |
|----------|------------------|------------------------|
| `CRETLI_BROWSER_EXECUTABLE_PATH` | (unset) | Absolute path to a Chromium/Chrome binary. Pinned over the automatic system probe. |
| `CRETLI_BROWSER_ALLOW_NO_SANDBOX` | (unset); `1` enables | Only switch that lets Cretli pass `--no-sandbox` to Chromium (see the **Docker** section). |
| `CRETLI_BROWSER_NETWORK_BOUNDARY` | `mvp-defense-in-depth` (default) \| `proxy` \| `required` | Which egress boundary must be satisfied before a session may start. |
| `CRETLI_BROWSER_PROXY_SERVER` | (unset) | The proxy Cretli hands to Playwright. Required by the `proxy` and `required` boundary modes. |
| `CRETLI_BROWSER_CDP_URL` | (unset) | Opt-in external Chrome/Chromium CDP endpoint. Makes the external mode available next to the built-in Chromium; it no longer replaces it. |
| `CRETLI_BROWSER_CDP_ALLOWLIST` | (unset) | Comma-separated hostnames allowed for CDP; each DNS answer must still be private, link-local, or loopback. |

Browser *capacity* and *respawn* knobs (`lib/browser/lifecycle.js`), the screencast flag
and the multi-instance switch live in their own documents — see
[docs/MULTI-INSTANCE.md](MULTI-INSTANCE.md) and
[docs/ARCHITECTURE.md](ARCHITECTURE.md) — and are deliberately not repeated here.

## Status vocabulary

`runtime.status` is a closed set (`BROWSER_RUNTIME_STATUS`):

| Status | Cause | What the operator does |
|--------|-------|------------------------|
| `available` | Driver and a Chromium binary resolved, boundary configured. May still carry `sandboxWarning` (see the **Docker** section). | Nothing. If `sandboxWarning` is set, decide explicitly between a non-root container and `CRETLI_BROWSER_ALLOW_NO_SANDBOX=1`. |
| `browser-unavailable` | Playwright package failed to import — `reason` starts with `Playwright runtime is not installed (`; or the boundary mode is unsatisfied — `reason` names the offending variable; or no Chromium binary exists at any probe path — see the missing-binary reasons in the **Installing Chromium** section. | Follow `reason`: install the missing binary (see the **Installing Chromium** section), or fix the boundary env (see the **Limited egress** section). |
| `unsupported-platform` | The host is Termux/Android, detected before any package or binary probe. Chromium is **deliberately not supported** as a Termux host — this is a platform decision, not a missing download. | Do not install Chromium and retry; it cannot change the verdict. Use the widget path instead (see the **Termux (Android)** section). |

## Session modes: built-in, external, auto

Cretli holds two drivers at the same time: the built-in Chromium launch driver and,
when a CDP endpoint is configured, the external Chrome driver. **Every session records
its own mode** (`builtin` or `external`; listed as `mode` on session descriptors).
`GET /api/browser/status` reports `modes: { builtin: { available, reason },
external: { configured, connected, reason } }` and `defaultMode`; the top-level
`available` is true when at least one mode can create sessions. A disconnected external
Chrome never marks the Browser `degraded` while the built-in Chromium is healthy.

The mode of a new session is `browserMode` when the caller passes one, else the default:

- **REST** `POST /api/browser/sessions` body `browserMode: "builtin" | "external"`
  (anything else is `400 invalid-browser-mode`). The body `mode` is the *chat* mode
  for the action guard and is unrelated.
- **MCP** `browser_open { url, browserMode? }` — applied only when a new session is
  created; an adopted or chat-bound session keeps its mode and the result reports it as
  `browserMode`. Agents may pass `builtin`, `external` or `auto`; omit the field for
  the default.
- **Default** `browserDefaultMode` in Settings (`builtin` | `external` | `auto`). When
  it is unset, an install with an endpoint configured uses `auto` (an unreachable
  Chrome falls back to the built-in Chromium) and one without uses `builtin`; choose
  `external` explicitly to refuse the fallback. `CRETLI_BROWSER_DEFAULT_MODE` pins it.

`auto` tries the external Chrome first. If the endpoint is not configured, the
workspace has not allowed the external browser, its single slot is busy, the
`proxy`/`required` network boundary cannot be enforced on it, or the connection fails,
the session is created in the built-in Chromium and the response carries a non-fatal
`warning: { code: "external-fallback", message }` (the message never contains the
endpoint address). An explicit `browserMode: "external"` never falls back and fails with
`external-not-configured`, `external-browser-consent-required`, `external-session-busy`
or `browser-unavailable`; the `browser-unavailable` message names the probed
`host:port` (under WSL with a loopback endpoint it adds a hint to use the Windows host
address) and tells the caller to retry with `browserMode: "builtin"`. A fallback session is an ordinary built-in session: workspace
consent and policy are unchanged and native networking never applies to it. The
external slot limit counts external sessions only, so built-in sessions are unaffected.
A crashed Chromium is relaunched without touching the external driver, and a CDP
disconnect closes only the external sessions. New external-session attempts retry
failed startup discovery, with concurrent attempts sharing one probe and a
five-second cooldown after failure. Recovery reads the current endpoint settings
and never replaces a driver changed while the probe was in flight. Saving an
unchanged endpoint also retries discovery when no external driver is installed.
CDP reconnects refresh `/json/version` because Chrome changes its browser
WebSocket identifier after a restart. Connections are shared across concurrent
sessions and use a bounded timeout. For `localhost`, discovery tries the validated
IPv6 and IPv4 addresses within one probe deadline; it never broadens the host
allowlist or falls back to a public address.

## Chrome access approval scope

The global Browser access dialog offers **Allow for this run** and **Allow for
this chat session** for Claude in Chrome. The latter covers subsequent agent
runs in the same chat and workspace until the approving Cretli login ends or
the server restarts. The grant stays in memory and is never inherited by a fork
or another workspace. Every action still checks the active login, Agent mode,
chat scope and delegation restrictions; extension site approvals still apply.

Built-in Browser navigation approval is separate: **Allow this site for the
browser session** already covers that origin until the Browser session closes.
**Always allow** saves the origin in the workspace allowlist.

## Browser run ownership

At the first `browser_*` call of a registered agent run, the server selects the
signed-in UI session attached to that chat or its fork parent. It records this
owner in the MCP execution snapshot for that run. Closing a tab, losing the
network or reconnecting from another device does not change the authorization
of the run already in progress or discard its Browser, cookies, cart or trace.
The login must still be valid: every tool call checks expiry, logout and whether
the login has become a Browser preview or an agent-only session.

A new run without an attached UI selects the reserved system owner, with its own
private Browser context. It cannot borrow a previous run's user owner merely
because a user Browser remains bound to the chat. Conversely, opening the UI
during a system run does not replace that run's Browser with a user Browser.
System sessions remain hidden from the user's Browser panel. Owner capabilities
are discarded when the run, delegation attempt, workspace or MCP incarnation
changes. Refreshing the same run's bridge configuration preserves them. Native
Cursor SDK Browser tools use the same per-call executor, so reusing an SDK
connection does not carry a previous run's authorization into a new run.

`forbidden-owner` means the current run is not authorized for the requested
Browser owner; it is not evidence that another chat took the Browser. The agent
can call `browser_open` once and retain the returned ids. `owner-session-ended`
means the authorizing login ended or became ineligible: the agent must stop
Browser actions and ask for a sign-in and a new run. Repeated opens cannot
restore the old run's authorization. Owner, workspace, chat ancestry and
plan/review restrictions remain enforced on each call. Standalone callers
without a registered run do not retain a user owner after the UI disconnects.

## Claude in Chrome (extension)

This is a third way to reach a browser, next to the two session modes above. It is
not a Browser session: the Browser panel and `browser_*` tools do not see it.
Every harness with the builtin Cretli MCP integration can use `chrome_tools`
and `chrome_call` in an interactive Agent chat:

1. Call `chrome_tools {}` to discover the extension's current tool descriptions
   and input schemas.
2. Call `chrome_call { tool: "tabs_context_mcp", arguments: {}, confirm: true }`
   to obtain the connection's tab group and tab IDs. Use `createIfEmpty: true`
   inside `arguments` when a new group is needed.
3. Call the discovered tools through `chrome_call`, passing their exact arguments
   (including the returned tab IDs). Image results also include a local file path
   for harnesses that only consume MCP text.

Cretli starts Claude CLI's `--claude-in-chrome-mcp` stdio server directly; it does
not start a Claude model or require the chat to use the Claude harness. Connections
are isolated by chat, harness session, workspace and signed-in Cretli owner. They
are reused across calls to retain the extension tab group, closed after ten idle
minutes and disposed with the harness session or server shutdown. At most eight
connections are retained. A failed action is never retried automatically.

The existing Claude harness also starts its CLI with `--chrome`, retaining its
native `mcp__claude-in-chrome__*` tools. Either path acts in the user's Chrome with
their signed-in accounts. The Browser URL policy and network boundary do not
apply; site permissions remain in the extension. Cretli does not enable the
extension's permission-bypass mode.

Delegations, Watcher orchestrators, Scout scans and read-only modes cannot use
these tools. The shared bridge additionally requires a valid signed-in Cretli
user and rechecks consent, owner and live mode before dispatching each action.
When workspace consent (`allowClaudeChrome`, default `false`) or a live chat
attachment is missing, a global **Browser access** dialog names the requesting
chat. A signed-in user can approve this run from any chat or panel without
changing Settings. Preview pages, agent login sessions and widget chats cannot
grant access. The approving login remains the owner across UI disconnects;
signing out revokes access. Approval expires after ten idle minutes and never
transfers to another run. Denial is retained for the run's request lifetime.
The tool waits up to 25 seconds; if the user answers later it returns
`browser-access-pending`, and the agent retries after approval. The shared HTTP
bridge allows 90 seconds for consent, extension startup and one action. No CDP
endpoint is needed.

The global dialog also shows pending built-in Browser navigation consent, with
the requesting chat name, origin, allow-once, workspace allowlist and deny actions.
It refreshes immediately on a consent event (`browserConsentChanged`) and when the
app becomes visible; while visible, a five-second fallback covers panels without a
chat socket. Inside the chat the same prompt is the shared `consent` chat widget in
the chat history (`{ kind: 'browser_nav', consent_id }`, see
[chat-widgets.md](chat-widgets.md#consent-widget)): it answers through
`POST /api/browser/consent/:id` (`once | allow | deny`) and stays in the history with
the server-recorded outcome after the answer or the timeout.

It needs Claude CLI installed, Chrome open, the connected extension signed in to
the same organization as Claude and an existing Claude Code subscription login,
even when another harness runs the chat. The shared bridge selects that login
independently of the chat authentication setting: chats can keep using an API key
while the bridge uses the local Claude Code login. Provider API keys and provider
overrides are removed from the bridge environment without changing chat settings.
The stdio flag is
an internal CLI entry point and may change after Claude CLI updates; bridge errors
identify the failed integration instead of substituting a browser. Claude Code
documents the integration as unsupported on WSL, but it connected from WSL through
Anthropic's `bridge.claudeusercontent.com` relay when tested, so a CLI update may
change that.

For downloading documents from the user's signed-in Chrome without modals, see
the Cretli extension design in [chrome-extension-bridge.md](chrome-extension-bridge.md).

## External Chrome over CDP

Set `CRETLI_BROWSER_CDP_URL` to use a real user-owned Chrome profile (for example
`http://127.0.0.1:9222`). Cretli probes `/json/version`, rejects credentials and
public DNS answers, then connects with `connectOverCDP`. A hostname must be
`localhost` or appear in `CRETLI_BROWSER_CDP_ALLOWLIST`; all of its DNS answers
must resolve only to private, link-local, or loopback addresses. The API reports
`modes.external.connected` (`unknown`, `true`, or `false`; the top-level
`runtime.mode`/`runtime.connected` describe the default mode's driver). One Cretli session is allowed at a time. The external browser is connected
only after the current workspace explicitly enables
`allowExternalBrowser` in Browser policy (default `false`). For a folder-scoped
session, consent from its single registered workspace also applies, even when
the folder has its own policy entry; ambiguous folders never inherit consent.
Workspace keys (`cretli:ws:<id>`) are stored as is, independent of the server's
working directory; see [settings-scope.md](settings-scope.md).
With
`CRETLI_BROWSER_NETWORK_BOUNDARY=proxy` or `required`, CDP is unavailable because
the external Chrome cannot be forced through Cretli's proxy. Existing user tabs and
the external browser/context are never closed; only the Cretli-created tab is routed
and closed. HTTPS probes connect to the verified literal IP, so the certificate
must be valid for that IP (the HTTP `Host` header does not change TLS
verification); Cretli does not disable certificate validation. Owned pages also
receive WebSocket routing and a CDP service-worker bypass. External Chrome cannot
receive Cretli's launch-only resolver/WebRTC flags, so WebRTC/TURN remains a
documented residual risk; ordinary HTTP(S), redirects, subresources, iframes and
owned-page WebSockets remain subject to the URL policy.

### Configuring the endpoint from Settings

The same endpoint can be set in **Settings → App → Browser → External Chrome**
instead of `.env`. It is stored as `browserCdpUrl` / `browserCdpAllowlist` in
`data/config.json` (`lib/browser/cdp-config.js`). `PUT /api/browser/runtime-config`
probes the address with the same checks as above before saving, then re-runs
`detectExternalRuntime()` and swaps only the external driver in place, so no
restart is needed; the built-in Chromium is not re-detected. An empty address removes
the external mode. `defaultMode` (`builtin` | `external` | `auto` | `''` to unset) is
saved with the same request and may change while sessions exist. An endpoint change is
refused with `409 sessions-active` only while an *external* session is open, and
with `409 env-locked` when `CRETLI_BROWSER_CDP_URL` is set in the environment, which
always wins.

### Native networking for public sites

By default every request of an owned page is replayed by Cretli through
`route.fetch()`, which Playwright executes from the Node process
(`APIRequestContext`), not from Chrome. That keeps redirects fully policy-checked,
but sites with bot protection see a Node TLS/HTTP fingerprint behind a Chrome
User-Agent and block the session (and can flag the whole public IP).

**Let Chrome load public pages itself** (`browserCdpNativeNetwork` in config.json,
external Chrome only, default off, applies live) changes that for requests the URL
policy allows and whose host resolves only to public addresses: they are continued
inside Chrome (`route.continue()`), so the site sees Chrome's own stack, cookies and
IP. Cretli's own origin and every loopback/private/link-local target keep the strict
replay path. Trade-off: Chrome follows server redirects of those requests itself, so
a redirect hop is not re-evaluated by the policy; Chrome's Private Network Access
still applies. The headless Chromium never uses this mode.

The built-in Chromium loads only the *main-frame document* of a public HTTPS site
itself; everything else is still replayed. There a separate CDP session pauses every
server redirect of that navigation, so each hop is checked against the URL policy
before it is sent. A redirect from another site to Cretli's own origin is blocked
(`self-origin-redirect`), because only the replay path adds the agent-page marker.
Popups, and tabs where the CDP guard cannot start, keep the replay path.

### WSL2 with Chrome on Windows

In the default NAT network mode WSL cannot reach Windows `localhost`, and Chrome's
debugging port listens on loopback only, often on IPv6 `[::1]`. Forward the port on
the Windows side of the WSL virtual interface (its address is the default gateway in
WSL, `ip route show default`), targeting IPv6:

```powershell
netsh interface portproxy add v4tov6 listenaddress=<wsl-gateway> listenport=9222 connectaddress=::1 connectport=9222
```

A `v4tov4` forward to `127.0.0.1` while Chrome listens on `[::1]` shows up as a
connection reset (curl exit 56). Never forward with `listenaddress=0.0.0.0`: that
exposes the debugging port, and the whole Chrome profile, to the local network. The
gateway address can change after a Windows or WSL restart. `networkingMode=mirrored`
in `.wslconfig` makes `http://127.0.0.1:9222` work directly, at the cost of changing
networking for all of WSL.

## Cretli Chrome extension

Cretli ships its own Manifest V3 extension (`extensions/cretli-chrome`) that lists and
downloads PDF/CSV documents from sites where you are already signed in, without
download dialogs or coordinate clicks. It is independent of Claude in Chrome and of
CDP. Design and decisions: [chrome-extension-bridge.md](chrome-extension-bridge.md).

1. **Install unpacked.** Download `/extensions/cretli-chrome.zip` from your Cretli
   origin (for example `https://127.0.0.1:3011/extensions/cretli-chrome.zip` on the
   same computer), extract to a permanent folder, then open `chrome://extensions`,
   enable Developer mode, choose "Load unpacked" and select the extracted
   `cretli-chrome` folder containing `manifest.json`. A checkout can also load
   `extensions/cretli-chrome` directly.
2. **Enable for the workspace.** Settings -> Interface -> Browser: tick "Let chats use
   my Chrome through the Cretli extension" (`allowCretliChromeExtension`) and save.
3. **Pair.** In the same tab press "Pair extension" and enter the one-time code in the
   extension options before it expires. Pairing, unpairing, domain approval and the
   kill switch need an interactive login.
4. **Approve domains.** Consent is per exact host and the first domain always needs
   your approval. Redirects to other hosts are never followed.

Downloads are streamed into `data/chrome-ext-downloads/<chatId>/` (PDF/CSV only,
20 MiB per file, 10 files and 50 MiB per command); each one is logged in the audit
table. The kill switch deletes the token, so the extension must be paired again.

### Pairing connection problems

For local installations (including Chrome on Windows with Cretli in WSL2 over
WSL's default `localhostForwarding=true` or `networkingMode=mirrored`), the
extension defaults to **`ws://localhost:3012/ws-chrome-ext`** (version 0.2.3).
When Cretli runs over HTTPS, it opens a loopback-only plain-HTTP listener on
`CRETLI_CHROME_EXT_WS_PORT` (default: main port + 1, i.e. `3012`; set `0` or
`off` to disable) that serves only `/ws-chrome-ext`, a minimal `/api/health`,
the extension update feed/ZIPs, and a `/` redirect to the main HTTPS UI. No
HTTPS certificate setup is needed for local pairing, and Settings -> Interface
-> Browser shows the exact local and remote URLs to paste. When Cretli runs
over plain HTTP, no extra listener is started and the local URL uses the main
port (`ws://localhost:<port>/ws-chrome-ext`).

For **remote** installations (Chrome on another machine), use
`wss://<host>:<port>/ws-chrome-ext` with a certificate trusted by the OS:
Tailscale (`tailscale cert`), your own domain with Let's Encrypt DNS-01, or a
local CA added to the OS trust store. A shared certificate cannot be shipped
with Cretli because its private key would be public and public CAs do not issue
certificates for `localhost`. For `wss://`, click **Open Cretli server** in
extension Options to verify reachability and certificate trust, and allow
local-network access if Chrome requests it (`localhost` and `127.0.0.1` are
different origins).

Click **Pair**, allow the optional server host permission, and use a freshly
issued code (valid for two minutes). Reachability is checked first and pairing
waits for server authentication before reporting success. Connection/network
failures, rejected codes and timeouts appear inline; the popup also shows
connection errors. No TLS validation is disabled and failed codes are not
silently retried. The workspace Browser policy must also enable Cretli Chrome
extension access before chats can use a paired extension.

Version 0.2.2 separates service-worker command messages from status broadcasts.
Options and the popup can stay open together without answering each other's
status requests. Missing worker replies are reported inline and status-dependent
buttons remain disabled until a valid reply arrives. The regression test
`tests/chrome-ext-browser.test.js` loads the real MV3 extension in a disposable
Chromium profile and covers simultaneous Options/popup, pairing against the test
bridge, update checks, kill/resume and unavailable-worker feedback.

### Extension releases and updates

Open the extension popup and click **Check for updates** once to grant optional
access to the paired Cretli server. Checks then run every six hours and on Chrome
startup/extension installation. A `NEW` toolbar badge and a versioned ZIP link in
the popup announce an available release. Checks use the paired server's HTTPS
origin, omit credentials, reject redirects and validate the version/download path.
They never download or execute JavaScript automatically. The feed includes the
archive's SHA-256 for manual verification.

Unpacked extensions cannot overwrite themselves. Extract the update over the
**same installed folder**, then click **Reload** at `chrome://extensions` while
no Chrome commands are running. Keep the extension installed to preserve pairing,
permissions and settings. Automatic installation on Windows/macOS requires a
Chrome Web Store release or managed enterprise distribution; see
[Chrome distribution options](https://developer.chrome.com/docs/extensions/how-to/distribute).

To publish a release, increment `extensions/cretli-chrome/manifest.json`'s version,
then run `npm run package:chrome-extension` (Python 3 standard library; no frontend
build or server restart). It writes an allowlisted ZIP, an immutable versioned ZIP
and `/extensions/cretli-chrome-update.json` under `public/extensions/`. These are
public static artifacts with no pairing tokens or runtime data. The directory is
gitignored; run the command on each installation distributing the extension, or
ship its generated files with the release. Existing versions cannot be republished
with different bytes. New source edits require a version bump and publication.

### WSL networking

The extension runs in Windows Chrome and connects to Cretli in WSL, the reverse of the
CDP direction above. With WSL2's default `localhostForwarding=true` the default
`127.0.0.1` bind is reachable from Windows as `127.0.0.1:<port>`; no `0.0.0.0` bind or
`netsh portproxy` is needed. With Cretli's self-signed HTTPS certificate open
`https://127.0.0.1:3011` once in the same Chrome profile and accept it. The manual
acceptance checklist (not run in CI) is in chrome-extension-bridge.md section 8.

## Installing Chromium

Playwright-managed download (lands in Playwright's own browser cache, whose location is
controlled by `PLAYWRIGHT_BROWSERS_PATH`):

```bash
npx playwright install chromium
# system libraries on Debian/Ubuntu, needs root:
npx playwright install --with-deps chromium
```

The repo's own e2e scripts use `PLAYWRIGHT_BROWSERS_PATH=0` so the download lands inside
the checkout instead of the home cache — the same override applies to the server if you
keep the browsers there.

System package instead (no Playwright download, matches candidate list above):

```bash
# Debian/Ubuntu
apt-get install -y chromium
# or pin an off-standard path
export CRETLI_BROWSER_EXECUTABLE_PATH=/usr/local/bin/chromium
```

Missing-binary reasons are verbatim actionable:
`Chromium is not installed at <path>. Run: npx playwright install chromium` when
Playwright knows a path but the file is gone, and
`Chromium executable not found. Install it or set CRETLI_BROWSER_EXECUTABLE_PATH.` when
nothing was found at all.

## Docker

The shipped image **does not provide the Browser**, and this is expected rather than a
defect. `Dockerfile` is `node:22-bookworm-slim` with `python3 make g++ ca-certificates`
and `npm ci`; it has no Chromium layer, no browser system libraries, and **no `USER`
directive**, so Cretli runs as root (uid 0). Two independent consequences:

1. **No binary** → `/api/browser/status` reports `browser-unavailable` with
   `Chromium is not installed at <path>. Run: npx playwright install chromium`
   (Playwright still returns an *expected* cache path even when the file is missing —
   the usual slim-image case). The message
   `Chromium executable not found. Install it or set CRETLI_BROWSER_EXECUTABLE_PATH.`
   applies only when `executablePath()` throws or returns nothing (see **Installing
   Chromium**).
2. **Root** → even after you add a binary, detection returns `available` **with**
   `sandboxWarning: Cretli runs as root: Chromium sandbox is unavailable. Set
   CRETLI_BROWSER_ALLOW_NO_SANDBOX=1 to explicitly accept --no-sandbox, or run as a
   non-root user.` Chromium's own sandbox cannot initialize under root without extra
   host privileges, so the real failure surfaces at launch, not at detection.

`--no-sandbox` is **never** appended silently. Playwright itself adds it whenever
`chromiumSandbox` is not `true`, so the driver always passes `chromiumSandbox: true`
unless the opt-in is set. It appears only when the operator sets
`CRETLI_BROWSER_ALLOW_NO_SANDBOX=1`, and then the warning flips to
`Cretli runs as root: launching Chromium with --no-sandbox (weaker isolation) because
CRETLI_BROWSER_ALLOW_NO_SANDBOX=1.` Accepting it trades away the renderer sandbox that
limits what a hostile page can do to the container — a real weakening, so prefer the
first option below.

### Adding Chromium to the image

Option A — non-root with a system Chromium (keeps the sandbox):

```dockerfile
FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium ca-certificates \
 && rm -rf /var/lib/apt/lists/*
# ... copy the app, npm ci, build the front ...
USER node
```

Option B — Playwright-managed download (`npx playwright install --with-deps chromium`),
which also needs root at build time and still leaves the runtime as root unless you add
a `USER`.

`docker-compose.yml` in the repo publishes `127.0.0.1:3011:3011`, mounts `./data`, and
sets `CRETLI_BIND`, `CRETLI_SETUP_TOKEN`, `USE_HTTPS` — **nothing
browser-related**. Enable the feature per deployment:

```yaml
services:
  cretli:
    environment:
      CRETLI_BROWSER_EXECUTABLE_PATH: /usr/bin/chromium
      # only if you cannot run as a non-root user:
      # CRETLI_BROWSER_ALLOW_NO_SANDBOX: "1"
```

**Host-level requirements are operator-verified, not shipped by Cretli.** Chromium's
sandbox needs unprivileged user namespaces and allows the relevant syscalls; some
container hosts block these by default. Whether you must grant an extra capability or a
relaxed seccomp profile is specific to your host and kernel — Cretli makes no claim
about it here, and the only supported escape hatch is the explicit
`CRETLI_BROWSER_ALLOW_NO_SANDBOX=1` above. Verify the outcome with
`/api/browser/status` plus a real `browser_open` on your host.

## Limited egress (`proxy` / `required`)

`detectBrowserRuntime()` resolves the boundary **before** the driver is used, and an
unsatisfied boundary is a hard availability failure — Cretli does not silently fall back
to direct egress. The external CDP mode cannot enforce `proxy`/`required`, so an
explicit `browserMode: "external"` is refused under them and `auto` uses the built-in
Chromium (which still goes through the proxy health check):

| Configuration | Result |
|-------------|--------|
| `CRETLI_BROWSER_NETWORK_BOUNDARY` unset, or `mvp-defense-in-depth` | Boundary `configured: true`, no proxy needed. Default mode; **not** an egress proxy. |
| `proxy` without `CRETLI_BROWSER_PROXY_SERVER` | `browser-unavailable`, `reason: "proxy requires CRETLI_BROWSER_PROXY_SERVER"`. |
| `required` without `CRETLI_BROWSER_PROXY_SERVER` | `browser-unavailable`, `reason: "required requires CRETLI_BROWSER_PROXY_SERVER"`. |
| `proxy` or `required` with a valid proxy URL | `available`; Chromium is launched with an explicit Playwright proxy and an empty bypass list. |
| `proxy` or `required` with a malformed `CRETLI_BROWSER_PROXY_SERVER` | `browser-unavailable`, `reason: "CRETLI_BROWSER_PROXY_SERVER must be a valid http(s), socks4, or socks5 URL"`. |
| Any other value in `CRETLI_BROWSER_NETWORK_BOUNDARY` | `browser-unavailable`, `reason: "Unsupported network boundary: <rejected value>"` — for example `Unsupported network boundary: strict`. The payload's `mode` falls back to the default name. |

In `required` mode Cretli also runs a bounded TCP reachability probe of the configured
proxy and reports it as `runtime.networkBoundary.proxyHealth`; `proxy` mode only records
a warning and still starts. The shipped egress proxy, its `CRETLI_EGRESS_*` environment
and exactly what it does and does not enforce are documented in
[docs/browser-egress-proxy.md](browser-egress-proxy.md) — that table is not duplicated
here on purpose.

Two environment facts that matter inside a container:

- Chromium is handed a **scrubbed** environment. `buildChromiumProcessEnv()` removes the
  parent-identity variables (`CODEX_SESSION_ID`, `CODEX_THREAD_ID`) and the proxy
  variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` in both cases). So a
  proxy exported to the container **does not** widen or supply the Browser's egress
  path — the only way Chromium gets a proxy is the explicit `CRETLI_BROWSER_PROXY_SERVER`
  above, which becomes a Playwright launch option.
- Every launch carries `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` on
  every platform, so with no proxy configured WebRTC gathers no direct UDP candidates.

## Termux (Android)

On Termux the Browser is **not supported by design**. `isTermuxHost()` matches any of:
`process.platform === 'android'`, a `PREFIX` containing `com.termux`, or a non-empty
`TERMUX_VERSION`. The check runs first in `detectBrowserRuntime()`, before Playwright is
even imported, so the answer is stable and cannot be fixed by installing packages:

```json
{
  "available": false,
  "status": "unsupported-platform",
  "reason": "Termux/Android as a Chromium host is not supported; use the widget fallback."
}
```

Use the phone's own browser for browsing and the widget integration for page
interaction: the widget `page_*` tools act on the page the user opened in a Cretli
widget, which is a different namespace from the server-side `browser_*` tools (see the
`browser_*` agent tools section of [../SECURITY.md](../SECURITY.md)). Everything else in
Cretli — terminal, chat harnesses, PWA — works on Termux; for the install itself see
[INSTALL.md](INSTALL.md) (`npm run start:termux`).

**Node version on Termux.** `engines.node` is `>=22.18` (native TypeScript type stripping: the
server loads `.ts` modules directly). The Termux `nodejs` package may lag behind that, and CI
cannot test Termux, so this constraint is not verified automatically. `npm run start:termux`
goes through `scripts/start-server-node22.sh`, which falls back to `npx node@22` when the
installed Node is older than 22.18; check `node -v` by hand if the server fails to import a `.ts` file.

## Checking availability

HTTP surface (both require an authenticated Cretli session; widget and foreign auth are
rejected):

- `GET /api/browser/status` → `{ ok, runtime, limits, namespace, wsPath }`, where
  `runtime` carries `available`, `status`, `reason`, `version`, `executablePath`,
  `sandboxWarning`, `networkBoundary` (`{ mode, proxyServer, configured, error }`, plus
  `proxyHealth` once a `required` probe has run) and `limits`. Fields such as
  `usingSystemChromium` exist only on the internal detection object — not on this JSON.
  When the driver is up, `runtime.reason` is `'ok'` even if detection used a system
  Chromium fallback; use `executablePath` (and boot logs) to distinguish sources.
- `GET /api/browser/health` → aggregated operator health: driver availability, Chromium
  process liveness, proxy state, respawn state and live session counts.

```bash
curl -sk https://127.0.0.1:3011/api/browser/status
```

Without a session, probe the same function directly from the checkout (this is the
fastest way to test a Docker or Termux change before deploying it):

```bash
node --input-type=module -e "
import { detectBrowserRuntime } from './lib/browser/runtime-detect.js';
const s = await detectBrowserRuntime();
console.log({ status: s.status, reason: s.reason, executablePath: s.executablePath, sandboxWarning: s.sandboxWarning });
"
```

In the UI, a chat's **Browser** panel is the end-to-end check: it drives `browser_open`,
which fails as `browser-unavailable` (HTTP 503) carrying the runtime `reason` as its
message when the feature is off. The same refusal path is pinned by
`tests/browser-session-manager.test.js` (*createSession reports browser-unavailable when
no driver is present*).

Existing tests that pin these statuses; they are the regression net for the behaviour
described above and are not duplicated here:

- `tests/browser-session-manager.test.js` — `createSession` reports `browser-unavailable`
  when no driver is present.
- `tests/browser-live.test.js`, `tests/browser-live-limits.test.js` — skip with a
  `browser-unavailable: …` message on hosts without a browser. Set
  `CRETLI_REQUIRE_BROWSER_LIVE=1` to turn each skip into a **failure**, which is how a CI
  or Docker image proves that Chromium is really there rather than quietly untested.
- `tests/browser-runtime-doc.test.js` — guards this document against drift: the status
  table, the covered env vars and the executable-path candidates must match the code, and
  each documented availability claim is re-executed against `detectBrowserRuntime()`.

## Security: this is not a complete SSRF boundary

Manual panel controls from a signed-in human are independent of the agent URL policy
and chat Plan/Ask mode: HTTP(S) navigation, redirects, resources and WebSockets use
normal browser networking, including LAN and localhost. Agent, preview and integration
logins cannot enable manual mode by sending a flag. Authentication, workspace isolation,
resource limits and a configured deployment proxy still apply.

A manual document is not automatically readable or controllable through MCP/SDK tools.
They return `manual-page-requires-navigation` until `browser_open`/`browser_navigate`
opens the URL through the agent policy. That navigation replaces the old document even
for fragment-only URLs, closes manual sockets and clears diagnostic buffers. Manual
navigation never adds agent permissions. Automatic panel viewport resizing does not
switch a tab to manual mode.

Agent `browser_open` and `browser_navigate` ask for chat consent only when a public
origin is absent from the workspace allowlist (`origin-not-allowed`). The tool waits
up to 20 seconds (configurable with `CRETLI_BROWSER_CONSENT_WAIT_MS`, capped at 25
seconds), then returns `consent-pending`; the card remains for ten minutes. Retry
after the user answers: a retry joins the pending card or uses the session-scoped
once grant or saved workspace allowlist. Explicit refusal returns
`navigation-denied`; too many pending cards return `consent-limit`. Without a live
chat client, the tool immediately returns `navigation-blocked` with an allowlist
hint. A newly created tab is closed when its prompt is denied or expires. The chat
card is a `consent` widget written into the chat history while the tool waits, so it
is visible immediately and keeps its outcome after a reload.

The workspace's **Allow private/LAN addresses** option also permits an allowlisted
domain whose initial DNS answer is RFC1918/ULA, such as an app using split DNS.
The domain still needs origin consent. A later change from a public address to
LAN, or to a different pinned LAN address, remains blocked as DNS rebinding.

Consent changes only the origin allowlist. It does not override local address,
port, DNS, self-origin, or redirect checks. Chromium's
`--host-resolver-rules` remains defense in depth, not a network boundary.

Restates the invariant in [../SECURITY.md](../SECURITY.md) ("Browser module SSRF model")
— do **not** read this document as claiming the Browser is a network boundary:

- The default `mvp-defense-in-depth` mode is deliberately not an egress proxy and does
  not claim complete DNS/SSRF isolation.
- Chromium resolves hostnames in its own network stack, separately from Node's policy
  check; `--host-resolver-rules` is defense in depth, not a hard IP-level guarantee.
- Shared manual/agent Chromium sessions retain IPv4 resolver pins but omit the
  process-wide `MAP * ~NOTFOUND` catch-all, so manual tabs can resolve arbitrary hosts.
  Agent WebSockets on all hosts are intercepted separately and checked against
  the current URL policy, including the scheme, port and self-origin debug opt-in.
  Cookies stay in Chromium's connection. Unattributed sockets keep the agent policy.
- A configured upstream proxy is a separate channel: `context.route()` cannot inspect
  traffic inside CONNECT/HTTPS tunnels, and the shipped egress proxy does no HTTPS MITM.
- WebRTC TCP/TURN relays remain possible outside the route policy.
- `CRETLI_BROWSER_NETWORK_BOUNDARY=required` narrows egress through a proxy you operate;
  it does not make the boundary complete, and `browser-unavailable` on a misconfigured
  boundary is a **fail-closed availability** result, not a security guarantee for
  anything that runs outside the Browser module.

For the origin allowlist, blocked ranges, self-origin rules and redirect re-validation,
read [../SECURITY.md](../SECURITY.md). For the standalone proxy, read
[docs/browser-egress-proxy.md](browser-egress-proxy.md).

## Related documents

- [../SECURITY.md](../SECURITY.md) — threat model and the Browser module SSRF model.
- [browser-egress-proxy.md](browser-egress-proxy.md) — the optional egress proxy.
- [INSTALL.md](INSTALL.md) — Linux, macOS, WSL2, Termux, Docker, LAN/HTTPS.
- [ARCHITECTURE.md](ARCHITECTURE.md) — HTTP/WS API and harness routing.
- [harness-browser-context-matrix.md](harness-browser-context-matrix.md) — how the
  `browser_*` tools and skill guidance are injected per harness.
- [MULTI-INSTANCE.md](MULTI-INSTANCE.md) — running several Cretli instances.

### Experimental calm pace mode

Settings → Browser → External Chrome has a **Calm pace** switch (internally `calmPaceMode`) immediately
below native public-page networking. Save to apply it to current and future
sessions without restarting. It is independent of native networking and also
works with built-in Chromium. It defaults to off.

Agent tool responses include guidance to inspect page changes, work sequentially,
scroll in small increments and wait for visible elements. Agent inputs receive a
350 ms pause, cursor travel over 12 steps (25 ms each), 90 ms click hold, and
scroll chunks of varying size spaced 45–120 ms apart (at most 20 chunks),
preserving the exact total requested distance. Keyboard typing defaults to
80 ms per character; locator fill clears the field then types its replacement
sequentially at 80 ms per character. Manual panel input
is unaffected. This is a pacing experiment, not a guarantee against bot checks.
No stealth flags, fingerprint overrides or CAPTCHA automation are enabled.

Implementation references: [Playwright mouse API](https://playwright.dev/docs/api/class-mouse)
and [keyboard API](https://playwright.dev/docs/api/class-keyboard).

Calm pace guidance also instructs agents to retain the shopping session, avoid reload
loops, stop on rate limits and respect an available Retry-After value. Access
challenges are handed to the user in the same Browser panel. After an uncertain
cart or checkout action, agents must inspect state before repeating it. Paid
orders require explicit approval of the items, delivery and total. The backend also records HTTP 429 responses while calm pace mode is enabled and
blocks agent input (including queued input) and navigation across that Browser
session until Retry-After expires. Both integer seconds and HTTP dates are
supported; missing or invalid values default to 60 seconds. A later response
cannot shorten an existing pause. Read tools and manual input stay available;
requests initiated autonomously by the page are unaffected. Cooldowns are
in memory and end when the session closes. Checkout approval remains an agent
instruction, not a checkout enforcement layer.

References: [HTTP 429](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/429),
[Retry-After](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Retry-After)
and [Playwright authentication state](https://playwright.dev/docs/auth).

## Screenshot storage and chat thumbnails

`browser_screenshot` (MCP and the Cursor SDK tools) writes each frame to a
durable per-chat store at `<dataDir>/chat-media/<chatId>/` (directories `0700`,
files `0600`, at most 50 files per chat shared by all media kinds). The result
carries the on-disk `path` plus `mediaUrl` (`/api/chats/<chatId>/media/<file>`);
the MCP text also gets a `Preview: <mediaUrl>` line. The chat renders the image
as a thumbnail in the Activity tray and the tool details, and it survives
reloads, other devices and server restarts.

- `GET /api/chats/:chatId/media/:file` has the same scope as
  `GET /api/chats/:id/history`, but widget and MCP-integration callers get 403.
  Bad ids or file names are 400, unknown chats and missing files 404, symlinks
  and paths outside the chat directory 400. Only JPEG/PNG/WebP/GIF are served
  (never SVG), with `nosniff` and `Cache-Control: private, immutable`.
- Image blocks returned by other tools (Claude `tool_result`, Codex
  `mcp_tool_call` results, e.g. the Read tool) are externalized into the same
  store and replaced in history by an `[image: <mediaUrl> <mime> <bytes>B]`
  marker (PNG/JPEG/WebP/GIF by magic bytes, no SVG, max 5 MB; `[image omitted]`
  otherwise). OpenCode is out of scope. Because the limit of 50 files is shared,
  such images can push out older screenshots; their thumbnails then disappear
  through `onerror`.
- Deleting a chat removes its `chat-media` directory. Closing the Browser
  session or restarting the server does not.
- `CRETLI_CHAT_MEDIA=0` disables the store; screenshots then fall back to the
  private temp directory (last 12 per chat, no `mediaUrl`, no thumbnail).
- Operator MCP sessions (no real chat) always use the temp fallback.


## Performance recording through agent tools

Use `browser_trc_start { browserSessionId, browserTabId, durationMs, confirm: true }`
in agent mode. It returns a UUID immediately after CDP starts and the marker is
inserted. The duration defaults to 60000 ms, with integer limits 1000–120000 ms.
Poll `browser_trc_status { traceId }` for `recording`, `finishing`, `ready` or
`failed`; once ready call `browser_trc_sum { traceId, topFunctions: 20 }`
(0–100 functions). Status includes byte size, a local path when ready, the chosen
`cdpSession` (`browser` or `page`), conditions, warnings and a failure code.
There is no early-stop tool. Closing the tab/session or losing the connection
fails the recording and removes its partial file.

The primary CDP session comes from `browser.newBrowserCDPSession()`; a rejected
factory/start falls back to a dedicated page session on that same Browser session.
Start/end/stream read/stream close all use the chosen session. Only one recording
can run across the entire server. Another capture, including DevTools in external
Chrome, returns `trace-busy`, without disclosing the other owner or session.
After a server restart external Chrome may still be tracing; the first new start
can therefore also return `trace-busy`. Stop that capture in its original owner
(e.g. DevTools) before trying again. Server restart discards trace status records.

Raw files are sensitive: CDP traces can contain URLs and page data from the whole
browser. They are stored as `<dataDir>/browser-traces/<UUID>.json`, mode 0600,
with a 512 MiB limit. Exceeding it produces `trace-too-large` and deletes the file.
Retention keeps at most six completed files or seven days and runs at every start
and completion; orphan files follow the same rules. Active files are excluded,
so six retained files plus one recording need at most approximately 3.5 GiB.
`Tracing.tracingComplete` and each CDP operation have a 30 s deadline; a missing
completion produces `trace-end-timeout` and detaches CDP. Disk/stream failures
also fail the capture, close its stream and discard partial files.

A fixed `performance.mark('cretli-trace-<UUID>')` expression runs immediately after
Tracing starts, retrying once on navigation context loss. The mark remains in the
page Performance buffer; no `clearMarks` is run. A second failure produces
`trace-marker-failed`. The parser selects the mark's process/thread, even if other
tabs share the same URL. It reads the file twice without collecting event arrays.
Missing marks return `trace-unsupported` with reason `no-marker`; a selected thread
without RunTask events returns reason `no-run-task`. These are distinct from an
idle trace with completed tasks. Arguments and raw events never leave the tools.

`durationMs` spans from the marker to the final event on its thread. `busyMs` sums
completed top-level RunTask intervals (`X` or paired `B/E`), excluding nested tasks;
`busyShare` is busyMs/durationMs. Incomplete tasks are counted separately. Tasks,
long tasks (>50 ms), longest task, UpdateLayoutTree, Layout and slotchange counts
and durations are included. Category times use event self time and approximate
DevTools Summary; use `busyMs` for comparisons. CPU `ProfileChunk` samples are
associated through the selected thread's `Profile` id, including chunks emitted
on other threads. Function names/script URLs are redacted. No samples means an
empty topFunctions list and `no-profile-samples` warning.

Conditions contain only booleans: `hidden`, `uiFreezeDiag`, `screencast`. True
values also appear in warnings because they can skew the measurement. Prefer a
visible external `/chat` tab with diagnostics and screencast off, and compare the
same profile before/after. Background capture can find the marker without tasks;
`no-run-task` is a valid result in that case. The recording uses fixed timeline,
V8 profiler, user timing and latency categories, without screenshots.

Live acceptance after an explicitly user-decided server restart: record 60 s on a
visible external `/chat`, confirm marker-derived metrics and nonzero busyMs, then
5 s with that tab hidden, confirm `hidden` and a found marker (metrics or
`no-run-task`). Report the selected CDP session in both cases. This operational
evidence is separate from mock-CDP regression tests; do not restart automatically.
