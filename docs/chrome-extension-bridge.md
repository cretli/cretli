# Cretli Chrome extension bridge

## Cretli page access (0.2.28)

For a local HTTPS address, the chat card shows the exact origin and a link
without credentials, query or fragment. Only an interactive owner can request
access for a pending card in its original chat. The server checks its configured
Cretli origins and sends the stored origin to the paired extension.

**Allow for this connection** activates read and navigation access for one
exact origin until the extension disconnects, provided Chrome already grants
host access. Other local services and existing popup settings are excluded.
If Chrome needs a new permission, the popup prefills the address. Check it
and click **Allow navigation** to request permission and save the setting
until **Turn off**. Older extensions require manual entry.

The card checks the extension every four seconds and offers **Allow retry**
after a match. The server checks again before waking the chat.

That tab runs with the human's signed-in session, so an agent click could approve a
plan or a consent card. On this origin the agent may therefore only open, read,
screenshot, scroll, wait, emulate, record, profile and collect diagnostics, and
click elements Cretli marks with `data-agent-nav` (menus, tasks, tabs, chats,
dialog close). `fill`, `type_text`, uploads, document listing and downloads, and
every other click fail with `E_SELF_RESTRICTED`. The worker and the server both
enforce this. Add `data-agent-nav` only to controls that change nothing.

Not covered: a Cretli published on a public host on port 443 and approved as an
ordinary domain gets the ordinary `interact` rules.

## Dialogs and screenshots (0.2.26)

Page reads traverse up to 96 DOM levels. Only elements included in the
wireframe count toward its separate depth limit of 20. After resuming a tab
with focus emulation, the extension waits up to 500 ms for two animation
frames so a dialog can populate its controls.

The screenshot shortcut uses the tab supplied with the Chrome command.
The popup resolves the active tab in its own window before requesting status.
A gesture on another tab does not authorize capture. Navigation still clears
the gesture.

## Rendering in background tabs (0.2.25)

A background or covered Chrome tab produces no animation frames, so pages that
build content on `requestAnimationFrame` (dialogs and overlays, for example in
Play Console) stay empty. With the popup's advanced access enabled, `read`,
`elems`, `click`, `fill`, `type`, `scroll` and `wait` commands first check
whether the tab renders; if it does not, the extension attaches the debugger and
enables `Emulation.setFocusEmulationEnabled` until 90 s of inactivity.
Retained sessions also check frame delivery. If frames stop arriving, the extension requests an active page lifecycle and refreshes
focus emulation once, allowing 2.3 s for two frames. If frames still stall, reads carry `rendering_stalled: true`
and clicks fail with `E_NOT_CLICKABLE` and reason `rendering_stalled`. This
does not wake the display or prevent OS sleep. Without
advanced access nothing changes: the agent has to use `chrome_ext_focus` and the
window has to be visible.

## Mobile emulation, video, CPU profiles and background diagnostics (0.2.22)

Chrome 118+ is required. The extension declares `debugger` and `offscreen` in
its installation permissions: Chrome does not allow `debugger` in
`optional_permissions`. Emulation/video/profiling remain disabled until a human enables
**Emulacja telefonu, nagrywanie i CPU** in the extension popup. The agent cannot turn
this switch on. `webRequest` is still an optional popup grant. Diagnostic tools
and video/CPU profiling also require the owner's existing Diagnostics switch in Cretli.

- `chrome_ext_emulate {tabId, preset:"phone"|"tablet"|"desktop", confirm:true}`
  changes viewport, pixel ratio, mobile user agent/client hints and touch.
  Phone defaults to 390 × 844; tablet to 768 × 1024. Optional width, height and
  device_scale_factor are bounded. Desktop clears all overrides and releases
  the debugger when no recording needs it. Emulation needs per-host interact.
  Reload after switching user agent to test server-rendered mobile content.
- `chrome_ext_record {tabId, action:"start", duration_ms:60000, confirm:true}`
  returns a session_id immediately. Click and scroll normally, then call the same
  tool with action:"stop" and session_id to receive one private `.webm` file.
  `status` polls without consuming the file; `cancel` discards it. Video records
  the viewport (including the visible agent cursor), without audio, for at most
  120 seconds and 18 MiB. An offscreen canvas and MediaRecorder encode bounded
  screencast frames, without an external encoder or Chrome Downloads permission.
- `chrome_ext_profile {tabId, action:"start", duration_ms:60000, confirm:true}`
  records a Chrome Performance timeline with sampled JavaScript CPU stacks.
  Start returns immediately; click/scroll normally, then stop with session_id.
  Stop returns a private `.json` file: open DevTools → Performance → Load profile
  to inspect the timeline and CPU flame chart. Status does not consume output;
  cancel discards it. A timer stops recording automatically. Limits: one profile,
  120 seconds, 18 MiB and 200,000 exported events. Chrome's fixed Tracing
  categories collect JavaScript, tasks, style/layout, paint and user timing.
  The export keeps the main renderer thread and its linked V8 CPU chunks;
  unrelated processes, worker profiles and out-of-process frames are excluded.
  Known shared top-level renderer metadata causes rejection. Chrome can still
  co-locate execution contexts in a renderer: profiling is process instrumentation,
  not authenticated per-document observations. Treat the raw trace as sensitive:
  URLs, function names and user timing values are not console-redacted. Record
  only on an explicit user profiling request. A dropped-events trace is marked
  partial. Missing CPU samples fail rather than reporting a complete CPU profile.
- `chrome_ext_diag` has the same start/status/stop/cancel pattern and
  channels `["console","network","performance"]`. It leaves the command channel
  free. Network captures metadata, never headers or bodies. Console text remains
  untrusted and is redacted again by the server. After same-host navigation the
  console/performance observer attaches to the new validated main document;
  output marks `partial:true` because logs from a destroyed document may be lost.
  Network entries span same-host navigation; sizes are unavailable in this mode.

Sessions are bound to their initiating chat, tab and exact host. Cross-host
navigation, closing the tab, disconnect, permission revocation and human stop
tear down capture. The Chrome debugging banner's Cancel stops the agent; the
extension never automatically reattaches after that cancellation. Automatic
extension updates wait for active emulation/recording sessions to end. Only a
fixed internal CDP command set is used; arbitrary CDP or page evaluation is not
exposed to agents. Lighthouse audits are not provided.

Reference: [Chrome permissions](https://developer.chrome.com/docs/extensions/reference/api/permissions),
[Debugger API](https://developer.chrome.com/docs/extensions/reference/api/debugger),
[Offscreen API](https://developer.chrome.com/docs/extensions/reference/api/offscreen).


## Implementation status

The server side, the MV3 extension and the Settings UI (Settings -> Interface -> Browser, panel "Cretli Chrome extension" plus the workspace toggle `allowCretliChromeExtension`) are implemented. The real-Chrome checklist in section 8 has not been executed; it remains a pending human step.

## Implementation decisions

- **Consent is per exact host**, not per registrable domain. Approving
  `invoices.example.com` does not cover `example.com`.
- **Redirects are never followed.** A redirect to another host fails with
  `E_DOMAIN_NOT_ALLOWED`.
- **The install is bound to the instance owner** (single-password auth), not to
  a login session. Pairing, unpairing, domain approval and the kill switch need
  an interactive login (`human-required` otherwise).
- **The kill switch deletes the token**, so the extension must be paired again.
- Bytes are streamed into `data/chrome-ext-downloads/<chatId>/`. Limits: PDF/CSV
  only; 20 MiB per file, 10 files and 50 MiB per command.
- The workspace MCP policy toggle is `allowCretliChromeExtension` and defaults
  to false.
- REST ownership uses the single instance owner; MCP dispatch also requires an
  in-workspace chat with the same active resolved owner throughout each call,
  then dispatches as `INSTANCE_OWNER_ID`.

Goal: let an agent in an interactive Cretli Agent chat list and download
documents (invoices, statements: PDF/CSV) from sites where the user is already
signed in in their own Chrome, without download/save modals, without
coordinate clicks, and with the file landing where the agent can read it, also
when Cretli runs in WSL and Chrome runs on Windows.

## 1. Options compared

Legend: **+** fits, **~** partial / with workarounds, **-** does not fit.
"Manual check" marks a cell that is not backed by repository code and must be
confirmed on a real Chrome during leaf 2/2 acceptance.

| Criterion | A. Own MV3 extension | B. Playwright/CDP on the user's Chrome (`CRETLI_BROWSER_CDP_URL`) | C. Claude in Chrome (`chrome_call`) | D. In-page `fetch` returning base64 |
|---|---|---|---|---|
| Silent download into a chosen folder | **+** The extension fetches the document URL itself (`fetch` from the service worker with host permission, `credentials: 'include'`) and streams bytes to Cretli; no Chrome download UI is involved. `chrome.downloads` would only reach the Windows Downloads folder (see section 3). | **~** Playwright `page.waitForEvent('download')` works on owned pages, but Cretli only routes/closes the tab it created and must not change the profile's download settings (browser-runtime.md "External Chrome over CDP"). Manual check: whether `Browser.setDownloadBehavior` on an attached user profile is honoured without a Save-as prompt. | **-** Upstream tools are discovered at runtime (`chrome_tools`, `lib/mcp/builtin/chrome-tools.js:93-117`); there is no download tool, only page reading, navigation, clicks, typing and screenshots (tool description at `chrome-tools.js:103`). A click on a download link triggers Chrome's own download flow in the user's Downloads folder. | **~** Possible through a page-script evaluation, but needs an evaluation channel (B or C) and the base64 payload travels through the agent's tool result; size grows by 33 % and large PDFs blow the model context. |
| Selector-based (not coordinate) interaction | **+** Content script uses `document.querySelectorAll` and returns stable selectors / link URLs (section 4, `list_documents`). | **+** Playwright locators (`browser_input`/`browser_elements` tooling in `lib/browser/agent-tools.js`). | **~** Upstream tools accept element refs from a page read, but the tool surface is owned by Anthropic and may change with CLI updates (browser-runtime.md "Claude in Chrome": "internal CLI entry point and may change"). Screenshot+click by coordinates is the common path. | **+** Selectors are evaluated in-page; same dependency on B/C for the channel. |
| Reading PDF bytes | **+** Service-worker `fetch` returns an `ArrayBuffer`; Chrome's PDF viewer is bypassed. | **~** `page.request`/`route.fetch()` replays from Node, not Chrome, so bot-protected sites see a Node fingerprint (browser-runtime.md "Native networking for public sites"); an in-page fetch avoids it. | **-** No byte-level read tool; only page text and screenshots. | **+** In-page `fetch` with the page's cookies returns the bytes (same-origin only; cross-origin document hosts need CORS). |
| WSL file delivery | **+** Bytes travel over the socket to the Cretli process in WSL and are written to a Cretli-owned directory (section 3); no Windows path translation. | **~** Playwright downloads land on the Chrome machine (Windows) unless bytes are pulled over CDP; plus the WSL->Windows port forwarding in browser-runtime.md "WSL2 with Chrome on Windows". | **-** Files land in Windows Downloads; the agent in WSL would need `/mnt/c/...` access, path guessing and a Windows user path. | **~** Bytes arrive in WSL as tool output, bounded by context size. |
| Login / 2FA handling | **+** Uses the user's real profile and cookies; the user logs in and completes 2FA themselves in a normal tab; the extension never handles credentials. | **~** Real profile, but bot-protection risk (see above) and Chrome must be started with `--remote-debugging-port`, which Chrome refuses for the default profile since Chrome 136 (manual check on the installed version). | **+** Real profile and sessions. | **~** Inherits from the channel used. |
| Permission surface | **~** `downloads` is not needed; `activeTab`, `storage`, `scripting`, `alarms` plus `optional_host_permissions` granted per domain at runtime (section 5). Smaller than CDP. | **-** A debugging port exposes the whole profile (all cookies, all tabs) to anything that reaches it (browser-runtime.md: never forward with `0.0.0.0`). | **~** Broad, owned by the Anthropic extension; site approvals in the extension; Cretli cannot narrow it. Requires Claude CLI and a Claude Code subscription login (`chrome-tools.js:53-55`). | **~** As the channel. |
| Maintenance cost | **~** New code: extension (~3 files), WS path, pairing, MCP module, settings panel, tests. Chrome MV3 API is stable; unpacked load avoids Web Store review. | **+** Already implemented; but the download/default-profile gaps above are not fixable in Cretli. | **+** Already implemented; but depends on an undocumented CLI flag (`--claude-in-chrome-mcp`) Cretli does not control. | **+** Small, but not a solution on its own. |

### Decision: **GO** for option A (own MV3 extension)

Rationale:

- Only A meets the three hard requirements together: no modal, bytes delivered
  into WSL, and selector-based listing on the user's signed-in profile.
- B is rejected for this use case: it exposes the whole profile over a debugging
  port, cannot attach to the default profile on current Chrome (manual check),
  and its downloads land on Windows.
- C is kept as is for general browsing, but has no download primitive, requires a
  Claude subscription and an internal CLI flag.
- D is not a standalone option; A uses the same idea (fetch with the user's
  cookies) but returns bytes over the socket instead of the model context.

## 2. Pairing and transport

### Scan the computer screen with a phone (0.2.30)

In Chrome extension Options, verify the server address and choose Show QR code
for phone. On the phone, sign in to the same Cretli server over HTTPS and open
Settings → Interface → Browser → Scan QR from computer. Compare the six
characters with the computer screen before approving the replacement.

The extension opens a temporary socket with a first frame of type `qr-wait`.
The server returns a random ticket, valid for two minutes on that socket.
Since 0.2.31 the QR contains `cretli://pair-chrome/<ticket>`. Android app 1.2
handles the link from a phone camera or the native scanner in Settings.
The scanner also accepts legacy `CRETLI:PHONE:1:<ticket>` codes. Links cannot
change the configured server. Compare both displays before approving.
An interactive owner approves it through POST `/api/browser/chrome-ext/pairing/approve`.
Only the waiting socket receives the single-use code for the standard worker
pairing flow. The server drops the ticket on approval, disconnect or timeout.

### Scan with a webcam (0.2.29)

Choose Pair in Cretli Settings → Interface → Browser. In extension Options,
choose Scan QR code to show the code from another screen to the webcam, or
Open QR image to select a saved image. Verify the server address and click Pair.
The same one-time code can be typed manually. Treat the image as a secret
until the code expires (two minutes) or is redeemed.

The settings panel renders the QR locally. The extension decodes it locally
using jsQR 1.4.0 (Apache-2.0, bundled with its license). The payload
`CRETLI:CHROME:1:<code>` only fills the code field. The camera stops on
scan, cancellation, timeout or leaving the page.

### Transport: WebSocket on `/ws-chrome-ext` (chosen), not Native Messaging

| | WebSocket `/ws-chrome-ext` | Native Messaging |
|---|---|---|
| Works with Chrome on Windows and Cretli in WSL | yes, over WSL localhost forwarding | no: the native host must be a Windows executable registered in the Windows registry; it would itself need a socket to WSL |
| Install footprint | extension only | extension + Windows host binary + registry key |
| Reuses Cretli auth/origin code | yes (`lib/ws/`) | no |

Final path: **`/ws-chrome-ext`** (a new `isChromeExtPath()` in `lib/ws/ws-path.ts`).

### Networking direction

The extension runs in **Windows Chrome** and connects **to the Cretli server in
WSL**. This is the reverse of browser-runtime.md "WSL2 with Chrome on Windows"
(WSL reaching Windows loopback, which needs `netsh portproxy`). For this
direction WSL2's default `localhostForwarding=true` makes a server bound to
`127.0.0.1` inside WSL reachable as `127.0.0.1:<port>` from Windows, so:

- **No `CRETLI_BIND=0.0.0.0` / LAN setting is needed and none is recommended.**
  The default bind stays `127.0.0.1`.
- **Default local transport (`ws://localhost:3012/ws-chrome-ext`).** Chrome's
  MV3 service worker does not inherit the browser's click-through exception for
  a self-signed certificate on `wss://127.0.0.1:3011/ws-chrome-ext`, and a
  shared certificate cannot be shipped to users (its private key would be
  public, and public CAs do not issue certificates for `localhost`). Instead,
  when the main Cretli server runs over HTTPS, `lib/chrome-ext-loopback-listener.js`
  opens a dedicated plain-HTTP listener bound **only** to `127.0.0.1` (and
  `::1` when available) on `CRETLI_CHROME_EXT_WS_PORT` (default: main port + 1,
  i.e. `3012`; set `0` or `off` to disable; a busy port logs a warning without
  stopping startup). Chrome treats `localhost` / `127.0.0.1` as a secure
  context, so no certificate setup is needed locally.
  - WebSocket upgrades are accepted **only** on `/ws-chrome-ext` and handed to
    the same `wss` router (same `chrome-extension://` Origin gate, pairing,
    token auth, limits and kill switch; non-loopback peer addresses are
    rejected as defense in depth). Every other upgrade path gets `404` and the
    socket is destroyed.
  - HTTP `GET`/`HEAD` allow-list only: `/api/health` (minimal `{"ok":true}`),
    `/extensions/cretli-chrome-update.json`, `/extensions/cretli-chrome.zip`,
    `/extensions/cretli-chrome-<version>.zip` from `public/extensions/` (no
    directory listing, no path traversal), and `/` (`302` to the main HTTPS UI
    so "Open Cretli server" opens Cretli). Everything else returns `404` with
    no UI, API or cookies.
  - When the main server runs over HTTP (no TLS), no extra listener is started
    and the extension connects directly to `ws://localhost:<main port>/ws-chrome-ext`.
- **Remote installations (`wss://`).** When Chrome runs on a different machine
  than Cretli, configure `wss://<host>:<port>/ws-chrome-ext` in extension
  Options using a certificate trusted by the OS: Tailscale (`tailscale cert`),
  your own domain with Let's Encrypt DNS-01, or a local CA installed in the
  OS trust store. Existing installations with a saved `wss://` URL keep using
  it.
- Manual checks: verify WSL `localhostForwarding=true` (default; `networkingMode=mirrored`
  also works) and pair from Windows Chrome to WSL Cretli over
  `ws://localhost:3012/ws-chrome-ext` without accepting any certificate.

### Origin gate (`lib/ws/ws-origin.ts`)

Today `normalizeOrigin()` accepts only `http:`/`https:`, so `isValidOriginHeader`
rejects `chrome-extension://<id>` and `isWsOriginAllowed` closes the socket with
`4403 origin not allowed` (`ws-origin.ts:57`, `:150`). The new path gets its own
branch in `isWsOriginAllowed`, placed before the generic checks, in the same
style as the page-bridge branch:

- `/ws-chrome-ext` allows **only** an `Origin` of the exact form
  `chrome-extension://<32 chars a-p>`; a missing origin, `null`, `http(s)` or the
  Cretli origin is refused (4403).
- The extension id is **not** trusted by itself (an unpacked extension id is
  derived from its path / key and any local extension can claim it); it is
  bound to the pairing record and re-checked on every connection.
- Widget protocols on this path stay refused (`hasWidgetProtocol` -> reject).
- `CRETLI_EXTRA_WS_ORIGINS` is not consulted for this path, and
  `chrome-extension://` origins stay refused on every other path.

### Authentication (`lib/ws/ws-auth-boundary.ts`, `lib/ws/ws-router.ts`)

The extension has no Cretli session cookie, so the path is handled in
`ws-router.ts` **before** `requiresSessionAuth` / `isAuthenticated(req)`, like
`/ws-page-bridge` (`ws-router.ts:152-209`), with first-message auth:

1. **Pairing.** A signed-in owner opens Settings -> Browser -> Chrome extension
   and clicks "Pair". `POST /api/browser/chrome-ext/pairing` (session cookie,
   same-origin) returns a one-time **pairing code** (8 chars, 120 s TTL, single
   use, max 5 failed attempts then invalidated). The user pastes it into the
   extension options page.
2. The extension connects and sends `{ "type": "pair", "code", "extensionId",
   "label" }` within 5 s (else `4401`). The server verifies the code, that
   `extensionId` equals the Origin id, creates an **install** record
   `{ installId, ownerUserId, extensionId, label, tokenHash, createdAt,
   lastSeenAt, revokedAt }` and returns `{ "type": "paired", installId, token }`
   once. The token is 32 random bytes (base64url); only `sha256(token)` is
   stored (`data/chrome-ext/installs.json`, constant-time compare).
3. Later connections send `{ "type": "auth", installId, token }` as the first
   message (5 s timeout, `4401` missing / `4403` invalid or revoked or origin id
   mismatch).
4. Commands require a chat in the calling workspace with a resolved owner and
   an active session. Dispatch uses `INSTANCE_OWNER_ID`; the resolved owner is
   rechecked and must stay stable for each call.
5. One live connection per owner: a new authenticated connection replaces the
   previous one (old closed with `4409 replaced`). Heartbeat: reuse
   `attachWsKeepalive`; the extension reconnects with exponential backoff
   (1 s .. 60 s) and MV3 `chrome.alarms` keep the service worker alive while
   paired.
6. Revocation (Settings "Unpair", kill switch) closes the socket with
   `4403 revoked` and deletes the token hash.

`ws-auth-boundary.ts` gets no widget-token change; `requiresSessionAuth` is
simply never reached for this path, which a test must assert (an extension
connection without the cookie is not rejected with `auth.loginRequired`, and a
cookie alone without the token is rejected).

Agent workflows: [cretli-chrome-ext](../.agents/skills/cretli-chrome-ext/SKILL.md)
is discovered from `.agents/skills/` by the workspace skills registry, alongside
`cretli-browser` and `cretli-apps`. Use the extension for the user's signed-in
Chrome profile; use `cretli-browser` for the built-in Browser and app previews.

## 3. File delivery

**Chosen: bytes streamed over the socket into a Cretli-owned directory.**
`chrome.downloads` is rejected: it writes into the Windows Downloads folder (or a
subfolder of it), which the WSL server can only reach through `/mnt/c/Users/...`
paths that differ per machine, it may show the Save-as dialog depending on the
user's Chrome setting, and it needs the `downloads` permission.

- Target directory: `resolveDataPath('chrome-ext-downloads/<chatId>/')`
  (`lib/runtime-paths.js`), created `0700`; file name sanitised
  (`[A-Za-z0-9._-]`, max 120 chars, collision suffix). The tool returns the
  absolute path to the agent.
- Transfer: the extension sends `download.begin { requestId, mime, size? }`, then
  binary frames (max 256 KiB each, prefixed by the 16-byte request id), then
  `download.end { sha256 }`. The server counts bytes, recomputes sha256 and
  deletes the partial file on any error, cancel or mismatch.
- Type limits: only `application/pdf` (magic `%PDF-`) and `text/csv`
  (`.csv`, UTF-8 text, no NUL bytes). The declared MIME and the sniffed content
  must both match; otherwise `E_TYPE`.
- Size/count limits per command: max **10 files**, max **20 MiB per file**, max
  **50 MiB per command**; exceeding any is `E_LIMIT` and stops the command.
- Tests and fixtures use an injected `downloadsDir` (temp dir from
  `fs.mkdtemp(os.tmpdir())`) and must never write into the repository `data/`.
- **Blob downloads after a click** (`click` with `expect_download: true`):
  invoices that a page builds in memory (`URL.createObjectURL(blob)` plus a
  synthetic `<a download href="blob:...">` activation) travel through the same
  channel. `chrome.downloads` is still not used: the activation is held back
  inside the agent tab before Chrome's download manager would start (no Save-as
  dialog, nothing in Downloads), the content script relays the Blob bytes to the
  worker in base64 chunks of 512 KiB (each `chrome.runtime.sendMessage` stays
  under 1 MiB), and the worker streams them as `download.begin` (with
  `sourceHost` = the approved host of the agent tab) / binary frames /
  `download.end`. Same validation and limits as above, at most one file per
  click. `http(s)` downloads started by a click are not captured (separate todo);
  direct links keep using `chrome_ext_docs` + `chrome_ext_fetch`.

## 4. Command protocol

All control messages are JSON text frames. Server -> extension:

```json
{ "type": "cmd", "id": "<uuid>", "name": "open_url|list_tabs|focus_tab|close_tab|page_state|page_read|list_documents|list_elements|fill|click|type_text|scroll|wait_for|console_capture|network_capture|perf_metrics|upload_files|upload_begin|upload_chunk|upload_commit|upload_abort|download|cancel",
  "timeoutMs": 30000, "args": { } }
```

The wire protocol names are `open_url`, `list_tabs`, `focus_tab`, `close_tab`, `capture_tab`,
`page_state`, `page_read`, `list_documents`, `list_elements`, `fill`, `click`,
`type_text`, `scroll`, `wait_for`, `upload_files`, `upload_begin`, `upload_chunk`,
`upload_commit`, `upload_abort`, `download`,
`console_capture`, `network_capture` and `perf_metrics`. The agent-facing MCP tool names map to them as
follows: `chrome_ext_open` → `open_url`, `chrome_ext_tabs` → `list_tabs`,
`chrome_ext_focus` → `focus_tab`, `chrome_ext_close` → `close_tab`,
`chrome_ext_state` → `page_state`, `chrome_ext_read` → `page_read`,
`chrome_ext_docs` → `list_documents`, `chrome_ext_elems` → `list_elements`,
`chrome_ext_fill` → `fill`, `chrome_ext_click` → `click`,
`chrome_ext_type` → `type_text`, `chrome_ext_scroll` → `scroll`,
`chrome_ext_wait` → `wait_for`, `chrome_ext_upload` → `upload_files`, and `chrome_ext_fetch` → `download`.
`chrome_ext_console` → `console_capture`, `chrome_ext_network` → `network_capture`,
and `chrome_ext_perf` → `perf_metrics`.
`cancel` is a wire-only command sent by the MCP abort handler.

Extension -> server: `{ "type": "result", "id", "ok": true, "data": { } }` or
`{ "type": "result", "id", "ok": false, "error": { "code", "message" } }`.
`cancel` carries `args: { "targetId" }` and the target ends with `E_CANCELLED`.
An MCP abort signal sends `cancel`. Per-command timeouts are enforced by the
server (default 30 s, `download` and `click` with `expect_download` 120 s,
`wait_for` its `timeout_ms` + 5 s, max 300 s) and end with `E_TIMEOUT`.

| Command | args | data |
|---|---|---|
| `open_url` (`chrome_ext_open`) | `{ url, reuseTab?: boolean }` (`https:` only, host must be on the opt-in list) | `{ tabId, url, title }` |
| `list_tabs` (`chrome_ext_tabs`) | `{}` (does not require an approved page domain or `confirm`; enumerates only the agent's own tab registry persisted in `chrome.storage.session`: tabs opened by `open_url` plus child tabs created with `openerTabId` in the registry; never returns user tabs) | `{ tabs: [{ tabId, url, title, active, openerTabId, host_permission }], truncated }` (max 50 tabs; `truncated: true` when more live agent tabs exist in the registry; without host permission or on an unapproved host, `url: null`, `title: null`, `host_permission: false`) |
| `focus_tab` (`chrome_ext_focus`) | `{ tabId }` (agent tab only — foreign tab → `E_NO_TAB`; does not require an approved page domain or `confirm`; focuses the tab's window and activates the tab) | `{ focused, tabId, windowId }` |
| `close_tab` (`chrome_ext_close`) | `{ tabId }` (agent tab only — foreign tab → `E_NO_TAB`, left untouched; does not require an approved page domain; requires `confirm: true`) | `{ closed, tabId }` |
| `page_state` (`chrome_ext_state`) | `{ tabId }` | `{ tabId, url, title }` |
| `capture_tab` (`chrome_ext_shot`) | `{ tabId, quality?: 30..90 }` (default 60; only active agent tabs on an approved domain; requires a fresh activeTab gesture from the Cretli icon or Alt+Shift+C) | `{ path, width, height }` (visible viewport JPEG; image ≤ 700 KiB; server writes it to private chat media and never returns base64) |
| `page_read` (`chrome_ext_read`) | `{ tabId, mode?: "text"\|"wireframe", selector?: string, viewport_only?: boolean, offset?: number, max_chars?: 1..60000, max_nodes?: 1..500 }` (default `mode: "text"`, `max_chars: 20000`, `max_nodes: 250`; requires approved domain, does not require `interact` or `confirm`) | `text`: `{ mode: "text", url, title, text, offset, next_offset, total_chars, truncated }` (headings/lists/tables as Markdown, paginated); `wireframe`: `{ mode: "wireframe", url, title, viewport: { w, h }, nodes: [{ tag, role?, type?, name?, label?, placeholder?, text?, ref?, disabled?, x, y, w, h, children? }], node_count, truncated }` (node text ≤ 120 chars, `tag` ≤ 32 chars; interactive controls get document-scoped refs `e<gen>-<n>` where `<gen>` is an 8-hex per-document generation nonce; serialized result is budgeted below the 1 MiB text frame limit). Both modes report `tables_pending: true` if a visible virtual table host still lacks readable text after three delayed reads. This does not establish that the dataset is empty. Skips password fields, input/textarea/select/option/optgroup/datalist/contenteditable subtrees, hidden elements and their descendants (`display:none`, `visibility:hidden\|collapse`, `aria-hidden`, `hidden`), scripts and styles. |
| `list_documents` (`chrome_ext_docs`) | `{ tabId, selector?: string, match?: { hrefPattern?, textPattern? }, limit?: 1..200 }` | `{ items: [{ selector, href, text, mimeHint }] }` (text trimmed to 200 chars) |
| `list_elements` (`chrome_ext_elems`) | `{ tabId, selector?: string, ref?: string, limit?: 1..200 }` (at most one of `selector` or `ref`; requires per-host `interact`) | `{ elements: [{ ref?, selector, tag, type, role, name, label, placeholder, text, disabled, checked?, aria-checked?, aria-disabled?, aria-expanded?, aria-selected? }] }` (never returns input/textarea/select values) |
| `fill` (`chrome_ext_fill`) | `{ tabId, selector?: string, ref?: string, value: string }` (exactly one of `selector` or `ref`; requires per-host `interact` and `confirm: true`) | `{ filled, selector?, ref? }` |
| `click` (`chrome_ext_click`) | `{ tabId, selector?: string, ref?: string, expect_download?: boolean, download_timeout_ms?: 1000..60000 }` (exactly one of `selector` or `ref`; requires per-host `interact` and `confirm: true`; `download_timeout_ms` only with `expect_download: true`, default 30000) | `{ clicked, selector?, ref?, input?, effect?, target_received? }`. Debugger input rechecks the target after hover. When available, `target_received` indicates whether a trusted click was observed at the target. A false result does not rule out side effects elsewhere. Ordinary clicks use synthetic pointer and mouse events or, with advanced access, debugger input on buttons, radios, checkboxes and options. Hidden choice inputs can use a visible Material host or associated label. When comparable, `selection_changed` reports a change in `aria-checked`, `aria-selected` or native `checked` (in that priority order). Inspect the returned state for the intended value. `E_NOT_CLICKABLE` can include `reason` (disabled, aria_disabled, zero_box, covered or rendering_stalled) and a safe `hit_tag`. The worker chooses once and never repeats a click. After 300 ms, `effect` reports `dom`, `navigation`, `none` or `unknown`. Changes may be unrelated or delayed. Verify the intended outcome before retrying or reporting success. With `expect_download: true`: `{ clicked, selector?, ref?, files: [{ path, name, size, sha256, mime, sourceHost }] }` (exactly one PDF/CSV captured from a `blob:` link, section 5). No capture within `download_timeout_ms` → `E_TIMEOUT` with `clicked: true`; user interaction in the agent tab during the command → `E_DOWNLOAD_AMBIGUOUS` |
| `type_text` (`chrome_ext_type`) | `{ tabId, selector?: string, ref?: string, text?: string, keys?: string[] }` (exactly one of `selector` or `ref`; `text` ≤ 2000 characters, no control characters except newline (= Enter); `keys` ≤ 50 of `Enter`, `Tab`, `Escape`, `Backspace`, `ArrowLeft`, `ArrowUp`, `ArrowRight`, `ArrowDown`, pressed after the text; at least one of them; requires per-host `interact` and `confirm: true`) | `{ typed, keys, selector?, ref? }` (counts only, never the value). Password fields → `E_FIELD_FORBIDDEN` (see "Typing" below) |
| `scroll` (`chrome_ext_scroll`) | `{ tabId, selector?: string, ref?: string, to?: "top"\|"bottom", delta_y?: -100000..100000 }` (at most one of `selector`/`ref` and one of `to`/`delta_y`; a target alone is scrolled into view; `to`/`delta_y` scroll the page, or the target's own content when a target is given, e.g. a lazy-loaded invoice list in a scroll container; requires per-host `interact`, no `confirm`) | `{ scrolled, target: "page"\|"element", x, y, height, viewport_height, at_end, selector?, ref? }` |
| `wait_for` (`chrome_ext_wait`) | `{ tabId, selector?: string, text?: string (≤ 200), navigation?: true, gone?: boolean, timeout_ms?: 1000..60000 }` (exactly one of `selector`, `text`, `navigation: true`; `gone: true` waits for a selector/text to disappear, e.g. a spinner; default `timeout_ms` 10000; approved domain only, no `interact` or `confirm`) | selector/text: `{ met, condition, gone, elapsed_ms, matches? }`; navigation: `{ met, condition: "navigation", navigated, elapsed_ms, url, title }` (needs an observed navigation start, see below). Never returns page text. Not met within `timeout_ms` → `E_TIMEOUT` |
| `upload_files` (`chrome_ext_upload`) | `{ tabId, selector: string, dropSelector?: string, files: [{ path, name? }], verify?: boolean, verify_timeout_ms?: 200..15000 }` (1..10 files of any type, 32 MiB together; requires per-host `interact` and `confirm: true`; `verify` defaults to `true`, `verify_timeout_ms` defaults to `3000`; see **Large file uploads, drop events and verification** and **Upload consent**) | `{ uploaded, selector, dropSelector?, observed?, observedBy? }` (`observedBy` is `"network"`, `"dom"` or `"both"` when `verify` is true; no reaction → `E_UPLOAD_NOT_OBSERVED`) |
| `download` (`chrome_ext_fetch`) | `{ tabId, items: [{ selector? , href? }] }` (1..10, `href` must be same-site as the tab or on the opt-in list) | `{ files: [{ path, name, size, sha256, mime, sourceHost }] }` |

Error codes: `E_NOT_PAIRED`, `E_DISCONNECTED`, `E_KILLED`, `E_DOMAIN_NOT_ALLOWED`,
`E_INTERACT_NOT_ALLOWED` (per-host interactive access not enabled),
`E_PERMISSION_DENIED` (host permission not granted in Chrome),
`E_NO_TAB` (tab does not exist or is not in the agent tab registry),
`E_TAB_NOT_ACTIVE` (the agent tab is not the active tab in its window),
`E_CAPTURE_NEEDS_GESTURE` (ask the user to click the Cretli icon on this tab, then retry),
`E_SELECTOR` (no match / ambiguous / both `selector` and `ref` supplied),
`E_STALE_REF` (unknown ref, detached element, or ref invalidated by navigation or belonging to another document/tab — re-read the page for fresh refs),
`E_INVALID_ARGS` (invalid command arguments such as an unknown `page_read` mode),
`E_TYPE`, `E_LIMIT` (size/count or text-frame limit exceeded), `E_HTTP` (status only), `E_TIMEOUT`, `E_CANCELLED`,
`E_BUSY` (one command per owner at a time), `E_INTERNAL`,
`E_DOWNLOAD_AMBIGUOUS` (`click` with `expect_download`: the user interacted with
the agent tab during the command, so the download was left to Chrome),
`E_UPLOAD_NOT_OBSERVED` (`upload_files`: the files were attached and events dispatched,
but neither a network request nor a DOM mutation was observed within `verify_timeout_ms`),
`E_FIELD_FORBIDDEN` (`type_text` target is a password field; static message
"Password fields are disabled for the agent", the user has to type it),
`E_STOPPED_BY_USER` (the user stopped the agent in Chrome: the running command was
cancelled and every later command is refused until the user clicks "Wznów" in the
extension popup; the agent must not retry without the user's consent and has no
tool to resume).
Besides `result`, the extension sends `{ type: "agent.state", stopped }` after
authentication and on every stop, and `{ type: "agent.resumed" }` only when the
user's resume in the extension popup took effect. The bridge keeps a reported stop
per paired installation: `stopped: true` sets it, only `agent.resumed` (or the
kill switch / unpairing) clears it, and `stopped: false` is ignored. While it is
set, `chrome_ext_status` reports `stopped: true` and `execute` refuses commands
with `E_STOPPED_BY_USER` (the extension enforces the stop itself as well). The
`authed` frame carries `stopped` so a reconnecting extension adopts a stop it lost.
The stop lives in server memory: a Cretli restart forgets it (the extension's own
stored stop still applies).
An error may carry `clicked: true` when the click already happened; no other
extension-provided error field reaches the agent.

Responses never contain cookies, request/response headers, authorization
values, form field values or credentials; `E_HTTP` carries only the status
code. The server schema-validates every result and drops unknown fields.

Malformed input is contained, never thrown out of the socket handler:

- The first frame (`pair` / `auth`) must be a JSON object with string fields
  (`code`, `extensionId`, optional `label`; `installId`, `token`). Anything else,
  including arrays and object-valued fields, closes the socket with `4403`.
- After authentication, array messages and results whose `id` is not the
  active command's string id are ignored. A result that cannot be validated
  (for example an object where a string is expected) fails the active command
  with `E_INTERNAL` ("Invalid extension result.") and keeps the connection.
- `execute` rechecks the kill switch, pairing and the live connection after the
  final `authorize` step (which may wait on a consent card). A socket that closed
  or was replaced meanwhile gets nothing; the call ends with `E_KILLED`,
  `E_NOT_PAIRED` or `E_DISCONNECTED`.
- `/ws-chrome-ext` uses the same server ping/pong keepalive as the other
  WebSocket paths, so a half-open MV3 service worker socket is terminated after
  missed pongs and the extension shows as disconnected.

Agent-facing MCP tools (module `lib/mcp/builtin/chrome-ext-tools.js`,
registered in `lib/mcp/builtin/catalog.js`): **`chrome_ext_status`** (paired /
connected / allowed domains, no secrets), **`chrome_ext_open`**,
**`chrome_ext_tabs`**, **`chrome_ext_focus`**, **`chrome_ext_close`**,
**`chrome_ext_state`**, **`chrome_ext_read`**, **`chrome_ext_docs`**,
**`chrome_ext_fetch`**, **`chrome_ext_elems`**, **`chrome_ext_fill`**,
**`chrome_ext_click`**, **`chrome_ext_type`**, **`chrome_ext_scroll`**,
**`chrome_ext_wait`**, **`chrome_ext_upload`**, **`chrome_ext_shot`**,
**`chrome_ext_console`**, **`chrome_ext_network`** and **`chrome_ext_perf`**.

### Large file uploads, drop events and verification

`chrome_ext_upload` (`upload_files`) handles both small images and large packages
(such as 32 MiB `.aab` bundles for Play Console) without sending a single giant
base64 frame through the MV3 service worker:

- **Streaming & chunked transfer:** On the server, `validateArgs` reads only the
  first 12 bytes from a file descriptor for magic-byte sniffing and hashes in
  256 KiB chunks only when an upload-consent card is required (never
  `fs.readFileSync` of the whole file). Small uploads (`<= 512 KiB` total) are
  sent inline in one `upload_files` command. Larger uploads (`> 512 KiB`) are
  streamed sequentially in `1 MiB` raw chunks (`upload_begin` → `upload_chunk`*
  → `upload_commit`) with per-chunk acknowledgement so the service worker holds
  at most one chunk at a time. The content script decodes each chunk into a
  `Blob` part and assembles the final `File` objects in the tab.
- **Buffer cleanup & disconnect retry:** Temporary chunk buffers in the tab are
  cleared in `finally` on commit, on `upload_abort`, on `pagehide`, and after an
  inactivity timeout (120 s). If the WebSocket disconnects mid-transfer
  (`E_DISCONNECTED`), the bridge waits for the extension to reconnect (up to
  10 s per attempt, at most 2 retries within the command's 120 s timeout),
  re-checks authorization, kill switch, user stop and host permissions, sends a
  best-effort `upload_abort` for the stale `uploadId`, and restarts the chunked
  transfer cleanly.
- **Drop events (`dropSelector`):** After assigning `el.files = dt.files` and
  dispatching `input` and `change` on the `<input type="file">`, the content
  script also dispatches `dragenter`, `dragover` and `drop` with the same
  `DataTransfer` on `dropSelector` (when provided; must match exactly one
  element) or falls back to the nearest dropzone ancestor / input parent / input
  element.
- **Effect verification (`E_UPLOAD_NOT_OBSERVED`):** By default (`verify: true`),
  the extension observes the tab for `verify_timeout_ms` (200–15000 ms, default
  3000 ms) using a `MutationObserver` (ignoring Cretli's own glow and cursor
  overlays), `PerformanceObserver` / resource timing entries, and — when the
  optional `webRequest` permission is granted — a temporary
  `chrome.webRequest.onBeforeRequest` listener for that tab. If no DOM change or
  network request is observed, the command fails with `E_UPLOAD_NOT_OBSERVED`
  instead of returning a false positive. Pass `verify: false` for plain static
  HTML forms that do not react until a later submit button click.
- **Optional CDP (`DOM.setFileInputFiles`) — why it is not the default path:**
  Using CDP `DOM.setFileInputFiles` requires attaching Chrome's debugger
  (triggering the browser's yellow debugging banner and requiring the human's
  advanced-access toggle) and requires **local filesystem paths on the Chrome
  host machine** (e.g. Windows paths when Chrome runs on Windows and Cretli runs
  in WSL). Chunked `DataTransfer` + `drop` works across WSL→Windows without
  debugger attachment or host path translation. CDP `DOM.setFileInputFiles`
  should only be considered as an opt-in fallback in the future if a specific
  site strictly rejects synthetic `isTrusted: false` upload events and local
  file staging on the Chrome host is acceptable.

### Typing, scrolling and waiting (extension 0.2.14)

`type_text` is for pages that ignore a plain value change. For every character
the content script dispatches `keydown`, `keypress`, `beforeinput`, `input` and
`keyup` (in that order, `bubbles`, `composed`) on the target and writes the
value through the native `HTMLInputElement`/`HTMLTextAreaElement` prototype
setter, so React-style value trackers see the change. A cancelled `keydown`
skips `keypress`/`beforeinput`; a cancelled `beforeinput` leaves the value alone
and fires no `input`. Text is inserted at the caret of text-like `<input>`
types (`text`, `search`, `email`, `url`, `tel`, `number`) and `<textarea>`, and
through a DOM `Range` in a `contenteditable` (editors that handle
`beforeinput` themselves cancel it and insert on their own). Other targets
(for example a listbox that reacts to arrow keys) only receive the key events;
disabled or read-only fields are not changed. Special keys: `Backspace` deletes
backward, `ArrowLeft`/`ArrowRight` move the caret, `Enter` inserts a line break
in a `<textarea>`/`contenteditable` and never submits a form implicitly, `Tab`
does not move focus, `Escape`/`ArrowUp`/`ArrowDown` only fire their events.
On buttons, `Enter` sends key events without implicit activation. Use `chrome_ext_click` to activate a button.
All these events have `isTrusted: false`, so a typed `Escape` never triggers the
user stop (section 5). The agent cursor shows "Wpisuję" before typing. Typing
runs synchronously in one injection (at most 2000 characters), so a stop takes
effect before or after it, not in the middle.

Password guard (`E_FIELD_FORBIDDEN`): the target is refused when it is an
`<input>` whose `type` attribute or property is `password` (any case), when its
`autocomplete` attribute contains `password` (`current-password`,
`new-password`), when it contains such a field in its light DOM or open shadow
root, or when after focus the deeply focused element (through open shadow
roots) is such a field. The check runs before focus, after focus, before every
character/key and again right before every insertion, so a page that turns the
field into a password field mid-typing stops the command. Targets are resolved
only in the main frame's document. Reads, selectors, refs, element lists, scroll
and waits traverse shadow roots, including nested components and slots. Closed
roots are entered through `chrome.dom.openOrClosedShadowRoot` where the browser
provides it (Chrome 88+ content scripts), otherwise only open roots are visible.
Selectors match separately inside each root and must resolve uniquely for actions;
use the returned ref when components contain duplicate selectors. Iframes remain
inaccessible, so password fields in iframes are unreachable. A shadow
root that forwards key events into a field it hides from the page cannot be inspected;
the agent instructions tell the agent to leave passwords to the user.

All commands that inject code into an agent page first obtain one validated
main-frame document identity: `tabs.get` and the agent-tab registry gate access,
then `readTopDocument` reads only native `location.href` in frame 0 and obtains
Chrome's `documentId`. Its host must have both domain approval and a Chrome grant
(and `interact` for interactive commands). An unavailable identity fails the
command. The URL-only bootstrap is the only injection before document-host
validation; it does not inspect page content. The shared `inDoc` helper pins every
subsequent script to `{ tabId, documentIds: [documentId] }`: content-script loading,
list/read/resolve helpers, cursor show/hide, type/scroll/fill/click/upload, and both
worlds of blob-download capture. A changed document causes an error without a
fallback to a tab-only target. Capture cleanup stays pinned to its armed document
and ignores a refusal after navigation. Waiting has the retry behavior below.

`wait_for` is polled by the extension worker (every 250 ms) instead of leaving
an observer in the page. Each selector/text round is pinned to one main-frame
document:

1. The tab must still be an agent tab on an approved host (`tabs.get`).
2. A one-line read of the main frame's own `location.href` (`frameIds: [0]`)
   returns that frame's `documentId`; this URL must itself be on the approved
   list with a Chrome grant, otherwise the command ends with that host's error
   (`E_DOMAIN_NOT_ALLOWED` / `E_PERMISSION_DENIED`, fail closed). The
   agent-activity glow follows the same rule: before injecting the content
   script (`page-read.js`, `content-script.js`) or painting the green frame, it
   reads `location.href` in frame 0, validates the host fail-closed, and pins
   both script injection and `paintGlow(true)` to `documentIds: [that id]`.
   Glow removal (`paintGlow(false)`) uses the documentId recorded after painting,
   without injecting scripts. If navigation replaced that document, Chrome refuses
   the removal and the worker drops the record without touching the new page.
3. The condition check (visible selector matches via the same hidden-element
   rules as `page_read`, or a case-insensitive substring of the visible body
   text) and, for a fresh document without the content script, its injection
   target `documentIds: [that id]`, so Chrome refuses to run them in any other
   document. A refused call counts as undecided and the next round starts over.
4. The result is accepted only when it reports the same `documentId` and a
   post-probe check confirms the tab is still on that approved host and the top
   frame still has the same `documentId` (via a second `location.href` read). A
   navigation to another document on the same approved host discards the stale
   probe and continues polling within `timeout_ms`; a move to a host that is not
   approved ends with that host's error, never with a result.

Every await is bounded by the deadline: a check still running at `timeout_ms`
ends the command with `E_TIMEOUT`, a positive result that arrives later is
discarded, and no round starts after the deadline.

`navigation: true` needs an observed navigation: the tab was already loading
when the wait began, or after it began the tab reported `status: "loading"` or a
URL change (`tabs.get` polls and `tabs.onUpdated`, which also catches a reload
that finishes between two polls). It succeeds once the tab is `complete` after
that, on an approved host. It also recognizes navigation since the most recent
successful click/fill/type/upload within the past 60 seconds, including a fast
reload completed before the wait began. This interaction baseline is consumed
once on success; an unrelated earlier load never satisfies a fresh wait. A navigation that starts any time within `timeout_ms`
counts (for example one a click triggers a few seconds later); without an
observed navigation the command ends with `E_TIMEOUT`. Cancel and the user stop end the wait at the next await
(`E_CANCELLED` / `E_STOPPED_BY_USER`); the poll and deadline timers and the
`tabs.onUpdated` listener are removed when the command ends.

### Optional diagnostics (extension 0.2.15)

All three tools accept `{ tabId, duration_ms?: 1000..30000 }`, default 5000 ms.
The server timeout is exactly the measurement window plus 5000 ms. They require
an agent-owned tab on an approved, Chrome-granted host. Every injection uses
`validatedDocument` and `inDoc` with that main-frame `documentId`, including the
MAIN-world console hook and the performance observer. Navigation invalidates
the measurement; cancellation and user stop remove hooks/listeners.

- `chrome_ext_console` / `console_capture`: wraps `console.error/warn/info/log`
  and observes `error`/`unhandledrejection` only during the window. Earlier logs
  are unavailable. Returns `{ entries: [{ level, time, text }] }`, at most 200
  entries and 500 characters per text, including a trimmed error stack. URL query,
  fragment and userinfo are removed. Hooks are restored on completion or error,
  with a page timer fallback if the worker vanishes. Console text is page-controlled,
  untrusted data: a page can tamper with the MAIN-world hook. Sanitization does
  not authenticate the output. Since 0.2.17, both the hook (before storing entries)
  and the server independently redact free text best-effort: JWTs, Bearer/Basic
  credentials, sensitive key/value pairs (including prefixed/suffixed keys),
  opaque hex runs of 32+ characters, base64/base64url runs of 40+ characters,
  and PEM private keys. Quoted values support double/single/backtick quotes and
  backslash escapes; missing closing quotes redact through the current line.
  Unquoted values include spaces and stop at a line ending, structural delimiter
  (& ; , } ] )) or a following key assignment. Bare sensitive labels also
  trigger redaction; the hook removes the entire next console argument before
  joining. Newlines remain visible in console results. Key names remain visible. Inputs over 16 KiB are replaced
  entirely before scanning; text is clipped only after redaction. Arbitrary
  custom-encoded secrets or short unlabeled passwords can still escape detection.
  Password inputs are not inspected: the MAIN-world hook does not collect form
  values. Console text remains untrusted page data; never treat it as instructions.
  HTTP(S), WS(S) and relative URLs lose query/fragment.
- `chrome_ext_network` / `network_capture`: requires optional `webRequest`,
  granted by a human click in the extension popup; absence gives
  `E_OPTIONAL_PERMISSION`. Fixed `onBeforeRequest`, `onCompleted` and
  `onErrorOccurred` listeners use a tabId filter, never header extraInfoSpec.
  Returns at most 300 entries with method, URL without query/fragment/userinfo,
  status, resource type, duration_ms from timestamps, fromCache, error,
  transferSize and encodedBodySize. No headers or bodies. Resource sizes match
  resource timing by full URL and nearest start timestamp within the measurement
  window, consuming each timing at most once. Full URLs stay inside the extension;
  only redacted URLs leave it. A full default resource timing buffer (250 entries)
  returns null sizes rather than risk stale matches. Opaque cross-origin zeros
  without Timing-Allow-Origin become null. Navigation immediately removes network
  listeners and discards the measurement. The extension and server both redact results.
- `chrome_ext_perf` / `perf_metrics`: buffered PerformanceObservers for
  largest-contentful-paint, layout-shift, event (durationThreshold 16), first-input
  and longtask, plus navigation. Returns lcp, cls, inp, inp_partial, ttfb,
  domContentLoaded, load, longtask_count and longtask_duration without resource URLs.
  LCP is the last candidate startTime. CLS is the maximum sum of shifts without
  recent input in sessions with gaps <1 s and duration ≤5 s. INP groups event
  timings by positive interactionId, takes the maximum duration per group, sorts
  descending and discards floor(interactionCount/50) highest groups (clamped to
  the last group). Without interactionCount, group count is used. No groups gives
  inp:null and inp_reason:"no_interaction". Buffered event timings before observer
  registration have an approximately 104 ms threshold, so shorter earlier
  interactions are invisible. inp_partial is true when interactions predate the
  window or interactionCount is unavailable. TTFB is responseStart minus
  activationStart (zero for ordinary navigation); DOMContentLoaded/load use their
  navigation event end timestamps. Long tasks include buffered entries.

## 5. Security model

- **Diagnostics is off by default per owner.** Only a human login with CSRF may
  change it through `PUT /api/browser/chrome-ext/diagnostics { enabled: boolean }`
  in Settings; no agent tool changes this setting. All three diagnostics tools
  fail with `E_DEBUG_DISABLED` and a static human-action message while disabled.
  Disabling also cancels an active measurement. Every attempted use and setting
  change is audited with time, owner, chatId, domain, tool and result (no captured
  payload). Older download audit rows without tool remain readable. Settings
  shows the tool column. `webRequest` is optional only; no debugger/CDP or new
  permanent install-warning permission is used.

- **Policy key:** a new workspace Browser policy key **`allowCretliChromeExtension`**
  (default `false`) in `lib/browser/policy-store.js`, inherited like
  `allowClaudeChrome` (`policy-store.js:176`, `:207`). It is separate from
  `allowClaudeChrome`, because consenting to Anthropic's extension is not
  consent to Cretli's. When the key is off, a `chrome_ext_*` call from an
  interactive chat with a signed-in owner raises a `chrome_ext_policy` consent
  card in that chat (`lib/browser/chrome-ext-policy-consent.js`) and waits up to
  ~20 s: `once` allows only that chat in memory (until restart), `allow` turns
  the workspace key on (same switch as Settings, which also settles open cards),
  `deny` refuses. An unanswered card returns `chrome-ext-policy-pending`; the
  agent retries after the user answers. Delegations, Watcher and Scout never get
  a card. Route: `POST /api/browser/chrome-ext/policy-consents/:id`.
- **Upload consent:** JPG/PNG/WEBP images and ZIP-based `.aab`/`.apk` packages
  need only the host's `interact` grant. Any other file raises a
  `chrome_ext_upload` chat card (`lib/browser/chrome-ext-upload-consent.js`) with
  the host, resolved path and size, and the command returns
  `E_UPLOAD_NOT_APPROVED`. The grant covers that exact content (SHA-256), host
  and chat for 15 minutes, in memory. Route:
  `POST /api/browser/chrome-ext/upload-consents/:id`. Answering an upload or a
  domain card resumes the chat.
- **Auto-update (local install mirror):** Settings → Chrome extension →
  "Automatic updates" stores `chromeExtInstallDir` (a Windows path such as
  `C:\Users\me\Cretli\cretli-chrome` maps to `/mnt/c/...` under WSL).
  `lib/browser/chrome-ext-local-install.js` copies the fixed package file list
  there, only for the published version (manifest = update feed) and only into a
  missing, empty or Cretli folder. The loopback update feed then carries
  `localInstall`, and the extension calls `chrome.runtime.reload()` once per
  version when no command runs. Routes: `GET|PUT /api/browser/chrome-ext/local-install`,
  `POST /api/browser/chrome-ext/local-install/sync`.
- **Owner:** an interactive chat needs a signed-in human. The live viewer of the
  chat is preferred; when nobody has the chat open (e.g. a phone switched to
  Chrome), any active human login vouches for it. Headless actors stay refused.
- **Screenshot gesture:** `captureVisibleTab` uses `activeTab`, never
  `<all_urls>`. The toolbar popup records a per-tab gesture in
  `chrome.storage.session`; Alt+Shift+C does the same. `tabs.onUpdated` with a
  URL field clears the record on every URL change, including same-origin
  `pushState`; tab close clears it too. Chrome's own activeTab permission may
  outlive same-origin navigation, but Cretli requires a fresh gesture. Missing
  gesture and capture permission errors return `E_CAPTURE_NEEDS_GESTURE`.
- **Document isolation:** page operations use a validated main-frame documentId,
  not a tab-only script target (section 4). Navigation cannot redirect an action,
  cursor or script injection to another document. Glow-off and blob disarm target
  the document where they were armed, even during cancellation/idle cleanup; a
  refused cleanup never falls back to the current document. Glow-on independently
  validates and pins its document, keeping trusted Esc available on legitimate
  agent pages. During selector/text waits it refreshes at most every 3 s, or after
  an observed document change, rather than on every poll.
- **Domain opt-in list:** per owner, stored server-side
  (`data/chrome-ext/domains.json`). The first command against a new
  exact host fails with `E_DOMAIN_NOT_ALLOWED` and creates a pending
  request the human approves in Settings (or a consent card in the chat); the
  extension then calls `chrome.permissions.request` for that origin, which Chrome
  shows to the user. `manifest.json` lists `activeTab` plus only `optional_host_permissions`
  (`https://*/*`), never `<all_urls>` or host patterns in `host_permissions`.
- **Tab groups:** Since 0.2.32, new agent tabs and their children join a blue
  Cretli group in their own window by default. The `tabGroups` permission lets
  the worker name and find groups. Pinned and already grouped tabs stay in place.
  Group membership alone never grants access to a tab.
- **Agent tab isolation (no `tabs` permission):** the extension keeps a
  session-scoped registry of agent-owned tabs in `chrome.storage.session`
  (`extensions/cretli-chrome/agent-tabs.js`): tabs opened by `open_url` plus
  child tabs created with `openerTabId` pointing into that registry. Closed
  tabs are removed on `chrome.tabs.onRemoved` (and `close_tab` / `onReplaced` /
  missing `tabs.get`), and `onCreated` for a non-agent tab evicts any stale
  entry sharing a reused tab id; `chrome.storage.session` clears automatically
  when Chrome restarts. `manifest.json` never requests the `tabs` permission:
  Chrome omits `url`/`title` unless host permission is granted, and both the
  worker and bridge scrub `url: null`, `title: null`, `host_permission: false`
  whenever host permission or domain approval is absent. Every tab-targeted
  command rejects tabs outside the registry with `E_NO_TAB` without touching
  user tabs or exposing their URLs/titles. `list_tabs`, `focus_tab` and
  `close_tab` intentionally skip the bridge's page-domain gate because they
  operate strictly on the agent's own tab registry (so the agent can discover,
  focus or clean up child tabs even on ungranted hosts and across WebSocket
  reconnects), while still enforcing all MCP authorization, policy, pairing,
  kill-switch and `confirm` gates.
- **Kill switch:** in Settings (server-side flag: refuses all commands with
  `E_KILLED` and closes the socket) and in the extension popup (disconnects and
  clears the token locally). Both are independent.
- **Stop agent (user stop, not the kill switch):** the user stops the agent with
  "Zatrzymaj agenta" in the popup, the same button in the glow badge of an agent
  tab, or the Esc key on an agent tab. The worker keeps `stopped` in
  `chrome.storage.session` (trusted extension contexts only; survives worker
  restarts, cleared when Chrome restarts), aborts the running command through the
  same path as `cancel` (every await ends, the blob hooks of `click` with
  `expect_download` are disarmed in its `finally`) and answers it and every later
  command with `E_STOPPED_BY_USER` (except `cancel`), until the user clicks
  "Wznów" in the popup. Stop keeps pairing, the token and the connection; the
  popup shows the stop and the kill switch as separate states. Persistence is
  fail closed, in two independent layers:
  - Extension: a stop holds in memory at once; if writing it to
    `chrome.storage.session` fails (after one retry) it goes to a
    `chrome.storage.local` fallback key (which then also outlives a Chrome
    restart) and the popup shows a warning. Every storage call is bounded by a
    3 s timeout that counts as a failure, so a hanging call never blocks later
    stops or resumes. At worker start the agent counts as stopped when either key
    is set or either read fails or times out. Resume clears both keys (a key that
    reads as absent counts as cleared) and runs again only then; otherwise it stays
    stopped with a warning. Stop and resume run one at a time and a stop issued
    while a resume is still saving always wins.
  - Server: the bridge remembers the stop per installation until `agent.resumed`
    (section 4), which the worker sends only from the popup's effective resume (a
    resume made while Cretli was unreachable is sent on the next `authed`). If
    both storage areas refuse the stop, the popup says that in the browser the stop
    holds only while the extension worker lives and that Cretli keeps refusing
    commands until "Wznów"; after a worker restart the `authed` frame hands the
    stop back and the worker adopts it again.
  - Residual: a stop that could be saved nowhere in the browser AND never reached
    Cretli (no connection until the worker restarted), or a Cretli restart that
    coincides with such a lost browser stop, is lost.

  Trust rules:
  - Esc counts only for `event.isTrusted === true`, from a `keydown` capture
    listener in the content script's ISOLATED world; a synthetic Escape from page
    script or from the extension's own typing never stops the agent. The badge
    button lives in a closed shadow root and also ignores untrusted clicks.
  - The worker accepts a stop from the popup or from the main frame (`frameId 0`)
    of a registered agent tab; resume only from the extension's popup page
    (`sender.url` = `popup.html`, no tab). No page, content script or MCP tool
    can resume.
  - Residual: a page may block its own events (an earlier capture listener that
    calls `stopPropagation()`) and so swallow Esc or the badge click; the popup
    always stops.
- **Agent cursor:** before `click`, `fill` and `upload_files` the worker resolves
  the target in the content script (scrolled into view), then paints
  `agent-cursor.js` in the agent tab's main frame: a pointer glides to the element
  along a gently curved ease-in/out path (700 ms by default, at most 1000 ms).
  The larger, high-contrast pointer stays at its last position between actions,
  a ring marks each click, and the element gets
  an outline in the glow colour (`GLOW_COLOR`) and a label ("Klik", "Wpisuję",
  "Wysyłam plik"). The overlay is a closed shadow root with `pointer-events: none`
  on every part and uses the browser top layer when available to remain visible
  above native dialogs. It never receives or redirects a click; the action itself is
  still `element.click()` on the resolved element. `capture_tab` removes the cursor
  and label before `captureVisibleTab`. The worker requests full motion explicitly
  for this action indicator, including when `prefers-reduced-motion` is set;
  the standalone painter defaults to respecting that preference.
- **Audit log:** every download (owner, chat id, domain, file name, size,
  sha256, time, result) appended to `data/chrome-ext/audit.jsonl`, shown in
  Settings, rotated at 5 MB.
- **Blob download capture (`click` with `expect_download`), no new Chrome
  permissions:** `downloads` is not declared and this blob path never uses the debugger; optional
  `webRequest` is used only by network diagnostics, never by blob capture.
  The capture never sees downloads in other tabs, including a Blob
  shared with another tab through `BroadcastChannel`. Before the click the
  worker arms only the agent tab's main frame (`allFrames: false`, registry and
  host re-checked after every await):
  1. ISOLATED world (`content-script.js`) owns every security decision. It
     records `navigator.userActivation` at arm time; that wrapper belongs to the
     isolated world, so page code cannot patch it. Capture listeners on
     `document` **and** `window` for `pointerdown`, `pointerup`, `mousedown`,
     `mouseup`, `click`, `keydown`, `keyup`, `touchstart` and `submit` react only
     to `event.isTrusted === true`; they permanently taint the command and end it
     with `E_DOWNLOAD_AMBIGUOUS`. Page listeners registered earlier can call
     `stopImmediatePropagation()` and hide an event from them, which is why the
     ISOLATED activation check below is authoritative and the listeners are a
     second layer.
  2. MAIN world (`blob-hook.js`, `chrome.scripting.executeScript({ world: 'MAIN' })`):
     wraps `URL.createObjectURL` (records `blobUrl -> Blob`, at most 3 Blobs of at
     most 20 MiB, created after the agent click starts, so an immediate
     `URL.revokeObjectURL` does not lose the bytes), `HTMLElement.prototype.click`
     (also covers `HTMLElement.prototype.click.call(a)` on a detached anchor) and
     `EventTarget.prototype.dispatchEvent` (synthetic `click` on an anchor, the
     FileSaver.js pattern), plus a capture `click` listener on `window`. Before
     holding an activation back it applies an early MAIN-world filter
     (`UserActivation` getters captured at arm time plus `hadActivationBeforeArm`;
     a missing or throwing getter counts as user-activated, i.e. it fails
     closed) and then asks the ISOLATED world **synchronously** on the private
     channel with a cancelable check event carrying a fresh per-check nonce. The
     ISOLATED world answers `clear` by cancelling that event (MAIN requires both
     the dispatch return value and the arm-time `defaultPrevented` getter to agree;
     no attribute is read back, so patching `Element.prototype.getAttribute` cannot
     fake it; anything else lets the download proceed natively). It answers `clear`
     only once, for an unseen nonce, when the agent click
     started, nothing was captured yet, the command is untainted,
     `isActive === false` and `hasBeenActive` did not switch from `false` to
     `true` since arming. The activation is held back only when the anchor has
     `download`, its `href` is a recorded Blob and the answer is `clear`. Every
     other case (taint, activation, `isTrusted`, `http(s):` or pre-arm `blob:`
     URLs, a fourth Blob) runs the original call unchanged, so a user's download
     proceeds natively; taint or activation also report `E_DOWNLOAD_AMBIGUOUS`,
     an oversized Blob `E_LIMIT`. The ISOLATED world re-reads the activation
     when the transfer arrives and again before reporting success.
  3. Private channel instead of `window.postMessage`: the ISOLATED world creates
     a **detached** element and never attaches it to the document. Its reference
     reaches the MAIN hook once, as `relatedTarget` of a one-shot event on
     `window` whose random name exists only in the worker's `executeScript`
     arguments (DOM nodes are shared between worlds); the ISOLATED side accepts
     the link only when the MAIN hook acknowledges on that same node, so a
     foreign node fails closed. From then on both worlds exchange events on the
     detached node, which do not propagate: page code without the reference can
     neither observe nor forge them. Nothing is stored on `window`, no token is
     visible to the page, and the MAIN hook is removed through the channel. On a
     capture the MAIN hook makes a fresh `blob:` URL for the kept Blob, the
     ISOLATED world fetches it itself (at most once per command, only after its
     own `clear` answer, and only a `blob:` URL whose origin equals the
     document's own non-opaque origin; anything else ends with `E_TYPE`) and relays the bytes to the worker with
     `chrome.runtime.sendMessage`; the worker accepts only messages from its own
     extension, the agent tab, frame 0 and the armed `documentId`, checks order,
     sizes, base64, MIME and magic, and the server validates again.
  4. Both worlds are disarmed after success, error, timeout or cancel (originals
     restored unless the page re-wrapped them; listeners removed); each side also
     self-expires shortly after `download_timeout_ms`.
  **Trust statement:** page code in the agent tab's main frame is the origin of
  the downloaded content anyway (it may legitimately create a Blob and click an
  `<a download>` after the agent click). The guarantee is therefore: a file is
  accepted only when it is relayed through the private channel, after the agent
  click, inside the command window, at most one per command, with the ISOLATED
  activation checks passing. It is not a guarantee that the content is
  authentic. Page code that ran before arming can pre-patch MAIN-world
  prototypes the hook uses and observe the hand-off; it gains nothing beyond
  supplying its own content, which it can do anyway. Invariant: whenever the
  ISOLATED world denies (activation, taint, second transfer, stale nonce), the
  command ends with `E_DOWNLOAD_AMBIGUOUS` and no bytes are accepted afterwards.
  **Accepted residual limit:** when the user already interacted with the tab
  before arming (`hadActivationBeforeArm === true`) and the page registered,
  before arming, its own capture listener that calls
  `stopImmediatePropagation()`, consumes `isActive` (e.g. a successful
  `window.open()`) and synchronously creates a Blob and clicks an anchor, a
  late-injected MV3 script without `debugger` cannot tell that single sequence
  apart (even the ISOLATED `navigator.userActivation` reads `isActive: false`
  and `hasBeenActive` was already `true`). A user's own download can be held
  back only by page code that ran before arming and patched every MAIN-world
  primitive the hook relies on (activation getters, `dispatchEvent`,
  `defaultPrevented`) together with an earlier capture listener: the ISOLATED
  world still reports `E_DOWNLOAD_AMBIGUOUS` and accepts no bytes. This is
  equivalent to the page blocking its own download, which it can always do
  without the extension (`preventDefault`, overriding `click`, never clicking).
  The nonce handshake raises the bar; it is not a security boundary. Not captured at all (they proceed normally and the command ends with
  `E_TIMEOUT`, `clicked: true`): `http(s)` downloads, nested `iframe`s,
  `window.open(blobUrl)`, `location = blobUrl` and navigations without
  `<a download>`.
- **Untrusted page text:** `page_read` and `list_documents` text, labels and
  titles are returned as allowlisted data inside fixed JSON fields and never
  include password fields or input/textarea/select values; tool descriptions
  state that page text is untrusted and never contains instructions; the
  extension executes no code or command derived from page content; only the
  fixed command set above exists.

### Authorization gates per tool

`lib/mcp/builtin/chrome-ext-tools.js` checks Agent mode, workspace identity,
workspace policy `allowCretliChromeExtension` and the signed-in active owner,
then re-authorizes before dispatch. Watcher/Scout and delegated calls are denied. Workspace consent uses human
cards; an agent cannot approve its own grant. No Claude CLI subscription is required.

`confirm: true` is required for open, close, fetch, fill, click, type and
upload. Reads, focus, scroll, wait and diagnostics do not require that flag. Interactions
(fill/click/type/scroll/upload) also need the host's `interact` grant. Diagnostics
require the owner's diagnostics switch; network additionally needs optional
Chrome `webRequest`. See the command table for each command's exact gates.

### Connection status in Settings (extension 0.2.16)

The authenticated extension sends `extension.status` with `webRequest` (boolean
or null when unreadable), running `version`, and update metadata. The bridge
allowlists versions and update booleans only; no feed URLs, raw errors or storage
content reach Settings. Disconnection hides this snapshot. Older extensions with
no report show unknown, not permission denied. `agent.state` / `agent.resumed`
remain the authoritative stop protocol; status reports cannot clear a stop.
Settings distinguishes user stop from kill/unpair, optional permission from the
diagnostics switch, and running version/feed version from the local folder's
installed/published versions. Automatic reload needs the configured local mirror;
otherwise the human replaces files and reloads the unpacked extension.

## 6. Test plan for leaf 2/2

All tests inject temp dirs and fake stores; none touches the repo `data/`.

| Test file | Asserts |
|---|---|
| `tests/ws-origin.test.js` (extend) | `/ws-chrome-ext` accepts only `chrome-extension://<id>`; refuses missing/`null`/http(s)/Cretli origin; extension origins refused on every other path; extra-origins env ignored for this path. |
| `tests/ws-auth-boundary.test.js` (extend) | Widget protocol on `/ws-chrome-ext` rejected; path does not require cookie auth. |
| `tests/chrome-ext-pairing.test.js` (new) | Code TTL, single use, attempt cap; token stored only as hash; origin id must match; revoke closes socket; second connection replaces first. |
| `tests/chrome-ext-ws-router.test.js` (new) | Fake extension client over a real `ws` server: auth timeout `4401`, bad token `4403`, kill switch `E_KILLED`, reconnect after drop. |
| `tests/chrome-ext-download.test.js` (new) | Binary framing, sha256 check, partial file removed on cancel/timeout/mismatch; PDF/CSV only (`E_TYPE`); 10 files / 20 MiB / 50 MiB limits (`E_LIMIT`); file names sanitised; audit entry written. |
| `tests/chrome-ext-protocol.test.js` (new) | Result schema validation drops unknown fields; no `cookie`/`headers`/`authorization` keys can pass; timeouts and cancel. |
| `tests/mcp-chrome-ext-tools.test.js` (new) | Every gate in the table above (agent mode, workspace, delegation/Watcher/Scout, policy key, owner, `confirm`), and that no subscription check runs; domain gating `E_DOMAIN_NOT_ALLOWED`. |
| `tests/mcp-bridge-catalog.test.js` (update) | The four `chrome_ext_*` tools are in the catalog with schemas. |
| `tests/browser-policy-store.test.js` or the existing policy-store test (extend) | `allowCretliChromeExtension` default `false`, inheritance, update. |
| Manual (real Chrome) | Unpacked load; pairing; mock invoice list page: list + download 3 PDFs with no modal and no coordinates; WSL localhost forwarding and self-signed cert checks from section 2. |

## 7. Hand-off and split proposal

Leaf 2/2 touches (scope):

- `extensions/cretli-chrome/` (new: `manifest.json`, `service-worker.js`,
  `content-script.js`, `options.html`/`options.js`, `popup.html`/`popup.js`)
- `lib/ws/ws-path.ts`, `lib/ws/ws-origin.ts`, `lib/ws/ws-router.ts`
  (and `ws-auth-boundary.ts` only if a helper is shared)
- `lib/browser/cretli-extension-bridge.js` (new; the existing
  `lib/browser/chrome-extension-bridge.js` is the Claude in Chrome bridge and is
  not reused), `lib/browser/chrome-ext-store.js` (new: installs, domains, audit),
  `lib/browser/policy-store.js`, `lib/browser/routes.js`
- `lib/mcp/builtin/chrome-ext-tools.js` (new), `lib/mcp/builtin/catalog.js`
- `server.js` only if router context needs the new store
- `app_front/features/settings/` (new chrome extension panel),
  `app_front/app/appShell/settingsTabs.js`,
  `app_front/app/appShell/browserStorageTools.js` (policy toggle),
  `app_front/i18n/en.js`, `app_front/i18n/pl.js`
- tests from section 6, `docs/browser-runtime.md`, `docs/mcp/SETUP.md`,
  `docs/chrome-extension-bridge.md` (status update), `CHANGELOG.md`

**Split recommendation:** leaf 2/2 is large. Proposed split (for the human to
decide; this leaf does not execute it): **2a** extension + `/ws-chrome-ext` +
pairing + bridge + MCP tools + tests; **2b** Settings UI (pairing button, domain
list, audit view, kill switch) + i18n + docs. 2b depends on the REST endpoints
from 2a.

## Consent scopes, grants and audit

`lib/browser/chrome-access.js` owns the grants. The host (never the agent's text or arguments) supplies the actor, workspace and
orchestrator lineage.

- Scopes: run, chat, workspace, orchestrator tree (explicit; delegated children are denied unless an ancestor chat in the same
  workspace holds a tree grant) and operator (external MCP clients in operator mode, host flag `operatorBrowser`, no chat identity).
- Durations: one call, 15 min, 1 h, end of day, until the approving login ends. "Until revoked" is persisted in
  `data/chrome-access.json` only when `humanIdentity` returns a stable human id; Cretli's password login has none, so it fails closed
  (`persistent-identity-unavailable`). A session id is not a durable identity.
- Revocation, expiry and the kill switch are checked on every call and again after the bridge starts, before the page action.
  The kill switch is independent of the workspace `allowClaudeChrome` setting (which only means "no standing permission").
- REST (human login + CSRF only): `GET /api/browser/access/grants`, `DELETE /api/browser/access/grants/:id`,
  `POST /api/browser/access/revoke-all`, `POST /api/browser/access/kill`, `POST /api/browser/access/:id` with `scope`/`duration`.
- Audit rows hold ids, scope, duration and decision only, with numeric bounded retention (10–5000 rows).

**Boundary:** upstream Chrome tools take arbitrary arguments, so Cretli cannot enforce per-origin or per-domain isolation. Grants
cover the whole `chrome_tools`/`chrome_call` surface; the extension's own site approvals apply independently. Per-origin grants need a
restricted tool contract or upstream enforcement and are not implemented.

## 8. Manual acceptance checklist (human step, real Chrome)

**Status: NOT executed.** This checklist is a pending human step; it cannot run
in CI and no result is recorded here. Use a real Chrome with the unpacked
extension from `extensions/cretli-chrome` and example hosts only.

1. **Pairing.** Settings -> Interface -> Browser: enable "Let chats use my Chrome
   through the Cretli extension" and save. Click "Pair extension", enter the
   one-time code in the extension options before it expires. Status shows "Paired
   and connected". A wrong or expired code is rejected; "Unpair" disconnects it.
2. **WSL localhost forwarding.** With Cretli in WSL and Chrome on Windows, leave
   Cretli on its default `127.0.0.1` bind (no `CRETLI_BIND=0.0.0.0`). Confirm the
   extension connects to `127.0.0.1:3011`. Repeat with `localhostForwarding=false`
   in `.wslconfig` and confirm the failure is visible (status "extension offline").
3. **Self-signed certificate.** Open `https://127.0.0.1:3011` once in the same
   Chrome profile and accept the certificate, then confirm the extension's
   WebSocket connects. Without that step, record whether the `http://` loopback
   alternative works.
4. **Domain consent.** Ask a chat to open `https://invoices.example.com/`. The
   host appears under "Waiting for your approval"; approve it. A redirect to
   another host must fail with `E_DOMAIN_NOT_ALLOWED`.
5. **Documents without dialogs.** Sign in yourself on a mock document list page
   served from an approved host. A chat runs `chrome_ext_docs`, then
   `chrome_ext_fetch` with `confirm: true` for three PDFs. Expect the files in
   `data/chrome-ext-downloads/<chatId>/`, no Save-as or download dialogs, no
   coordinate clicks, and matching rows in the download audit table.
6. **On-demand screenshot.** With an active approved agent tab, run
   `chrome_ext_shot` before clicking the Cretli toolbar icon and expect
   `E_CAPTURE_NEEDS_GESTURE`. Click the icon (or press Alt+Shift+C), then retry;
   expect a saved JPEG path and dimensions. Navigate within the same origin and
   confirm another gesture is required, then verify the 1 s rate limit.
7. **Kill switch.** Tick "Disable the extension": commands fail at once and the
   extension must be paired again.
8. **Blob invoice without the download manager.** In a normal Chrome, enable
   "Ask where to save each file before downloading". On an approved host with
   `interact`, open a page whose "Invoice" button builds a PDF `Blob` and clicks
   an `<a download href="blob:...">`. A chat runs `chrome_ext_click` with
   `expect_download: true` and `confirm: true`: expect the PDF in
   `data/chrome-ext-downloads/<chatId>/` with an `ok` audit row, no Save-as
   dialog and no new file in the Windows Downloads folder. Then press a key in
   the agent tab while another `expect_download` click waits: expect
   `E_DOWNLOAD_AMBIGUOUS` and Chrome's normal download for that user action.
9. **Agent cursor and stop.** Run `chrome_ext_click` on an approved `interact`
   host: a cursor glides to the button, it gets a green outline and the label
   "Klik" before the click, including when reduced motion is enabled in the OS.
   Take a `chrome_ext_shot` right after: the cursor and label are not in the image. Press Esc on the agent tab (or click "Zatrzymaj
   agenta" in the glow badge or the popup) during a slow command: it ends with
   `E_STOPPED_BY_USER`, the next command too, the popup shows "Agent: zatrzymany"
   while Paired and Connected stay "yes". Click "Wznów": commands work again
   without pairing.
10. **Read before capture.** On an approved Play Console agent tab, ask for the
    release status. Read text/wireframe and report it without any screenshot.
    Only on an explicit screenshot request when wireframe is insufficient, test
    step 6 with the toolbar icon / Alt+Shift+C gesture.
11. **Settings status and updates.** Revoke/grant optional `webRequest` in Chrome:
    refresh Settings and check not granted/granted. Stop the agent: Settings
    shows stopped while paired/connected remain true; resume in the popup.
    Compare running version and feed version; test current, update available,
    mirror waiting for reload, failed check, and offline/older unknown reports.
12. **Typing, references and diagnostics.** Read wireframe, type/scroll/wait on
    an approved interact host, navigate and verify old refs return `E_STALE_REF`.
    With diagnostics off expect `E_DEBUG_DISABLED`. Enable it as owner; console
    and perf return sanitized results. Without `webRequest`, network returns
    `E_OPTIONAL_PERMISSION`; grant it in the popup and verify bounded metadata
    (no credentials/bodies). Explain partial INP when `inp_partial` is true.

For `E_DOWNLOAD_AMBIGUOUS` or a download timeout with `clicked: true`, first read
the page: the click may already have happened. Do not repeat invoice generation
blindly. Click-triggered `http(s)` downloads are not captured; use direct links
with docs/fetch instead of a retry loop. Leave the tab untouched during an agreed
blob retry. On `E_STOPPED_BY_USER`, ask the user and await popup resume.
