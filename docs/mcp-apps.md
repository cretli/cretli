# MCP Apps (`ui://` Views in chat)

Cretli hosts [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) (extension
`io.modelcontextprotocol/ui`, spec `2026-01-26`): an external MCP tool can ship an HTML View
(`ui://` resource) that the chat renders next to the tool call. Background, measurements and
the decisions behind this design: [mcp-apps-spike.md](mcp-apps-spike.md).

Sections: [server side](#server-side), [front: sandbox host](#front-sandbox-host) and
[threat model](#threat-model). Bridge-harness capture is described in [Bridge harnesses](#bridge-harnesses-claude-codex-cursor-sdk-and-the-support-table).

## Server side

Code: `lib/mcp/mcp-app-resources.js` (metadata, resource read, cache, sidecar),
`lib/mcp/mcp-runtime.js` (negotiation, catalog, call), `lib/agent-harness/event-normalizer.ts`
(`tool_call.ui`), `lib/agent-harness/llm-tool-loop.ts` and
`lib/chat-widgets/types/mcp-app.js` (widget instance).

### Capability negotiation

Every external MCP `Client` (`connectExternal`) advertises

```json
{ "extensions": { "io.modelcontextprotocol/ui": { "mimeTypes": ["text/html;profile=mcp-app"] } } }
```

in `initialize`. Servers usually expose `_meta.ui` only to clients that advertise it. It is sent
for every harness: the tool catalog is shared across harnesses, and a harness that cannot
render a View only receives a few extra metadata keys. The built-in Cretli MCP has no
`ui://` resources.

### Catalog: `_meta.ui` and `visibility`

`fetchAllTools` keeps the tool definition's `_meta.ui` as a normalized `ui` field on the
catalog row: `resourceUri` (only `ui://…`; fallback to the legacy flat key
`_meta["ui/resourceUri"]`), `visibility` (`model` / `app`), `csp`, `permissions`,
`prefersBorder`. A tool without UI metadata keeps exactly the previous row shape
(`name`, `description`, `inputSchema`).

`listTools` returns the list handed to harnesses (managed tool loop, bridge catalog, watcher
gate). Tools whose `visibility` does not include `model` (for example `["app"]`) are filtered out
there, at listing time. The cached catalog (`getCachedTools`, shared catalog) keeps them, and
`callTool` still runs them, so the View bridge can call them. Blocking a model call to an
app-only tool by guessing its name is part of the security stage.

### Call: resolving the View

After a successful external `tools/call` (`callTool`), the runtime resolves the View before
any harness compresses the result:

1. `resourceUri` = the result's `_meta.ui.resourceUri`, else the result's flat
   `_meta["ui/resourceUri"]`, else the tool definition's `ui.resourceUri`. On a cold catalog
   cache (TTL expired, no prior listing) the definition is refetched on the same connection, so a
   definition-only URI is not lost. That `tools/list` lookup follows the call's cancellation and
   has a short budget (3 s, `CRETLI_MCP_APP_DEF_TIMEOUT_MS`); on timeout or abort the call
   returns its result without `ui` and never fails.
2. `resources/read { uri }` on the **same connection**. Only an HTML content item
   (`text/html…`, `text` or base64 `blob`) is accepted.
3. Size cap `MCP_APP_HTML_MAX_BYTES` = 2 MiB (UTF-8 bytes / decoded blob). Above it the call
   gets **no `ui`** and the server logs `MCP app HTML over the size limit; tool call has no ui`
   with the server id, tool and URI. Above `MCP_APP_HTML_WARN_BYTES` = 1 MiB a warning is
   logged and the View still renders.
4. Cache: per server, isolated connection (session/workspace + config fingerprint), MCP client
   object and URI for 5 minutes (at most 64 entries), holding the HTML and its SHA-256. A `ui://`
   URI is never served from another connection's cache, and a reconnect starts a fresh scope. `invalidateServerConnections` clears a server's entries.
5. Sidecar: the HTML is written once per content hash to
   `data/chat-media/<chatId>/mcp-apps/<sha256>.html` (mode 600, atomic rename). It is removed
   with the chat's media. History and widget props never carry the HTML. A chat without a
   media store (store disabled, operator session, invalid id) gets no `ui`.
6. The `UIResourceMeta` of the content item (`_meta.ui`: `csp`, `permissions`,
   `prefersBorder`) wins over the definition's values.

A failed read, a non-HTML resource or a sidecar error never fails the tool call: the call
succeeds without `ui`, and the tool output the model sees is unchanged.

`callTool` then returns `{ ok, output, raw, compression, ui? }`. `ui` also carries the
server-side fields `sha256` and `serverId`.

### `tool_call.ui`

`buildToolCallEvent({ …, ui })` adds a `ui` object with only the public keys:

| key | meaning |
| --- | --- |
| `uri` | `ui://` resource URI |
| `mediaUrl` | sidecar reference `/api/chats/<chatId>/mcp-apps/<sha256>.html` |
| `widgetId` | id of the `mcp-app` widget instance (managed harnesses) |
| `csp` | declared CSP domains (validated by the security stage) |
| `permissions` | declared permissions |
| `prefersBorder` | border hint |
| `visibility` | the tool's declared visibility |

Without a View (no `ui`, or no `ui://` URI and `mediaUrl`) the event is byte-identical to the
previous shape: no `ui` key at all. `mediaUrl` is served to the sandbox host by
`GET /api/chats/:chatId/mcp-apps/:file` ([front](#front-sandbox-host)). The chat-media image
route does not serve `.html` files.

### Managed harnesses (`llm-tool-loop.ts`)

OpenRouter, Mistral, Zai and MiMo run `runLlmToolLoop`. `executeTool` passes the MCP `ui`
through. For a completed call with `ui`, the loop creates a server-only widget instance
(`createdBy: 'server'`) through `getMcpAppWidgetBridge()` with the props
`{ server_id, resource_uri, call_id }` (references only, see
[chat-widgets.md](chat-widgets.md)). The completed `tool_call` event then carries
`ui.widgetId`. The chat id comes from `mcpContext.chatId`. A failed creation (no store, invalid
chat) logs a warning, and the event keeps `ui` without `widgetId`.

`mcp-app` is server-only: `widget_show` refuses it, so a model cannot make Cretli render
arbitrary server HTML.

### Bridge harnesses (Claude, Codex, Cursor SDK) and the support table

These harnesses call external MCP tools through `POST /api/mcp/bridge/call` and report them through
their own event streams, which never carry `_meta.ui`. Capture works in two steps:

1. **Record.** The route runs `callContextTool` (the same `callTool` as above, so the size cap, the
   sidecar and the `_meta` rules are identical) and stores the resolved `ui` with
   `recordMcpUiCapture` in `lib/mcp/mcp-execution-registry.js`. The reply to the harness is unchanged
   and never carries `ui` (it holds the server-side `sha256`/`serverId`).
2. **Claim.** When the harness' normalizer sees the tool call **completed**
   (`claude-event-normalizer.ts` `tool_result`, `codex-event-normalizer.ts` `mcp_tool_call`,
   `lib/sdk/sdk-bridge-ui.ts` for the raw Cursor stream) it asks `createBridgeUiResolver`
   (`lib/agent-harness/bridge-ui-resolver.ts`) to claim the capture. The resolver creates the
   server-only `mcp-app` instance through the same `getMcpAppWidgetBridge()` as the managed loop and
   the event gets `ui` (public keys, `widgetId`). Only the registry is read: a `_meta.ui` in the
   harness' own tool result is ignored. History replay needs nothing more, because the stored event
   keeps `ui.widgetId` and the instance lives in the chat widget store.

Matching key: chat id + `mcp__<runtime>__<tool>` (the harness-wrapped `mcp__cretli_bridge__…`
prefix is stripped) + canonical JSON of the arguments. Two parallel calls of one tool with different
arguments are assigned to the right events even when they complete in the opposite order. Rules:
only the same tool with the same canonical arguments matches (identical arguments are served in call order). There is no fallback: a call whose arguments match no capture gets no View, and the pending capture stays for its own call until it expires (fail closed). The Claude normalizer passes `tool_use.input` and the Codex one `item.arguments` verbatim, so the arguments the harness reports are the ones the bridge received; a harness that rewrites them loses the View rather than risking a wrong one. A repeated completed event of one call (Codex
`item.updated` then `item.completed`) keeps the same widget. Limits: a capture is claimed once,
expires after 10 minutes, at most 32 per chat and 256 in total (oldest evicted first), and is
dropped with the chat's execution context. Entries are per chat, so another chat can never claim them.

Security is not widened: the View is rendered only through the `mcp-app` widget, so the UI
allowlist, consent for declared CSP/permissions, the 2 MiB cap and the sandbox gate of
[Threat model](#threat-model) apply at render time exactly as for the managed loop. A View over the
size cap, a non-HTML resource or a failed read has no `ui`, hence no capture and no widget.

| Harness | Status | Notes |
| --- | --- | --- |
| `openrouter`, `mistral`, `zai`, `mimo` (managed, `runLlmToolLoop`) | supported | `ui` from `callTool` directly; test runs the loop per transport |
| `codex` | supported | `mcp_tool_call` items; test through the real bridge route and normalizer |
| `claude` | supported | `tool_result` blocks; test through the real route and normalizer |
| `sdk` (Cursor) | supported for two event shapes, not verified live | namespaced `mcp__cretli_bridge__mcp__<runtime>__<tool>` names, and the `McpToolCall` shape (`name: 'mcp'`, `args = { providerIdentifier, toolName, args }`, `@cursor/sdk` tool-call types; the layout recorded in `tests/sdk-plan-guard.test.js`). Only `providerIdentifier: 'cretli_bridge'` is accepted. Matching runs in `lib/sdk/sdk-bridge-ui.ts`, called by both stream broadcast sites; no live Cursor run was done |
| `opencode`, `codebuddy`, `deepseek`, `qwen`, `antigravity` (plugins) | not supported: the plugin event pipeline is not part of the core normalizers and was not changed or tested | the bridge still records the capture, it simply expires; a plugin can call `createBridgeUiResolver`/`attachBridgeUi` in its own normalizer |

### Tests

`tests/mcp-apps-bridge-capture.test.js` runs the real bridge route and the claude, codex, sdk and managed paths (parallel calls with inverted completion, replay, no-`_meta` behaviour, isolation, TTL and caps).
`tests/mcp-apps-runtime.test.js` covers metadata parsing, the flat fallback, the
definition-only URI, cache, size cap and warning, capability negotiation and `visibility`
filtering, against `tests/helpers/mcp-apps-fixture-server.js`.
`tests/mcp-apps-tool-call.test.js` covers the unchanged no-UI event, the public `ui` keys, the
server-only `mcp-app` type, and a managed loop run that creates the `mcp-app` instance.

## Front: sandbox host

Code: `app_front/features/chat/widgets/sandbox/` (`cr-mcp-app.js` component, `mcpAppBridge.js`
JSON-RPC host, `mcpAppModel.js` source/host-context helpers, `index.js` renderer),
`lib/chat-widgets/sandbox-proxy.js` (routes). One host renders every iframe widget type of the
widget registry ([chat-widgets.md](chat-widgets.md)): `mcp-app`, `app` with `props.view: "embed"`
and `custom:<id>`. `cr-chat-widget` dispatches `mcp-app` to `cr-mcp-app` and `custom:<id>` to
`cr-custom-widget` (`widgets/custom/`, framed from its approved snapshot on the widget proxy, see
[chat-widgets.md](chat-widgets.md), "Custom widgets"); the instance and its
`live → done | expired` lifecycle are the widget contract's.

### Where a View comes from

- **`tool_call.ui`** (managed harnesses): the tool block (`history/views/toolBlocks.js`) renders a
  `cr-chat-widget` for `ui.widgetId` and remembers the call's `ui`, tool name, `args` and `result`
  by widget id (`rememberMcpAppCall`). The host reads them from there.
- **`item.host`** of the widget read (`GET /api/chat-widgets/:id`): optional server enrichment
  `{ mediaUrl?, html?, toolName?, toolInput?, toolResult?, csp?, prefersBorder?, tools? }`. For a
  live `mcp-app` instance the server adds `tools` (`[{ name, visibility }]` of the View's MCP
  server, from the catalog cache). `app` embed and `custom:<id>` supply their View here in their
  own stages. Only a same-origin `/api/…` `mediaUrl` is accepted.

Without a View the host shows a short "no view" note.

### Separate origin: double iframe

```
Cretli page ── iframe sandbox="allow-scripts allow-forms" src=/sandbox-proxy?host=<origin>&csp=<declared>
                 └─ proxy (opaque origin) ── iframe sandbox="allow-scripts allow-forms" srcdoc=<View HTML>
                                               └─ View (opaque origin)
```

Neither frame gets `allow-same-origin`, so both run in **opaque origins**: no access to the Cretli
`document.cookie`, `localStorage` or DOM (the e2e test asserts all of them), and their requests
are cross-site. This replaces the spike's second listener on `PORT + 1` (no extra port to bind,
expose or serve with TLS); the proxy route lives on the main server.

`GET /sandbox-proxy` (public, no session read, no API data):

- `host` must be an `http(s)` origin whose host:port equals the request `Host`; otherwise 403.
- The response carries the View's CSP as a **header** (the `srcdoc` View inherits it):
  `default-src 'none'`; `script-src`/`style-src 'unsafe-inline'` + declared `resourceDomains`;
  `img-src`/`media-src data: blob:`, `font-src data:` + `resourceDomains`; `connect-src`
  declared `connectDomains` or `'none'`; `frame-src about:` + `frameDomains`;
  `object-src 'none'`; `base-uri` declared or `'none'`; `form-action 'none'`;
  `frame-ancestors <host>`. Declared domains are accepted only as plain origins
  (`scheme://[*.]host[:port]`, at most 32 per list), with Cretli's own origin, `localhost` and
  loopback/private addresses stripped ([threat model](#threat-model)).
- The inline proxy script relays JSON-RPC: from the parent only when `event.origin === host`,
  to the View with `'*'` (opaque target), from the View to the parent with the fixed `host`
  origin. It creates the View once, on `ui/notifications/sandbox-resource-ready`, always with
  the fixed sandbox flags (a host-supplied `sandbox` value is ignored). `sandbox-*` methods never
  cross to the View.

`GET /api/chats/:chatId/mcp-apps/:file` (authenticated, not for widget/MCP-integration tokens):
serves the sidecar HTML as `text/plain` with `Content-Security-Policy: sandbox`, so it is inert on
the Cretli origin even when opened directly. The host fetches it and hands it to the proxy.

The host accepts messages only from its own proxy window (`event.source`); the proxy origin is
`"null"`.

### Bridge (spec `2026-01-26`)

Handshake: proxy → `ui/notifications/sandbox-proxy-ready`; host → `sandbox-resource-ready
{ html }`; View → `ui/initialize`; host answers `protocolVersion: "2026-01-26"`, `hostInfo`,
`hostCapabilities` and `hostContext`; View → `ui/notifications/initialized`; host →
`ui/notifications/tool-input { arguments }` and `ui/notifications/tool-result` (a managed
`{ output, ok }` result is sent as `{ content: [{ type: "text" }], isError? }`). Nothing is pushed
before `initialized`.

| Message | Host behaviour |
| --- | --- |
| `ui/notifications/host-context-changed` (host → View) | Changed keys only. Sent on `cr-theme-change` (theme + `styles.variables`) and `cr-lang-changed` (`locale`), and on display-mode changes |
| `ui/notifications/size-changed` | Sets the iframe height, clamped to 48–2400 px |
| `tools/call` | `mcp-app`: the host refuses a tool whose listed `visibility` lacks `app` with `-32001` before any request; otherwise `POST /api/chat-widgets/:id/tools-call` on the View's server, whose 403/404 also map to `-32001`. `custom:<id>` and `app` embed: the same route runs a builtin Cretli tool after the shared tool gate (`lib/chat-widgets/custom/tool-gate.js`); `consent_required` maps to `-32004`, other refusals to `-32001`. Not live: `-32002` |
| `ui/message` | Inserts the text blocks into this chat's composer and focuses it; **never sends** |
| `ui/open-link` | `http(s)` only; a `cr-dialog` asks the user. Opened → `{}`, declined → `{ isError: true }` |
| `ui/request-display-mode` | `inline` / `fullscreen` (top-layer overlay over the whole page with an exit button); anything else keeps the current mode; answers `{ mode }` |
| `ui/update-model-context` | Kept on the bridge (`modelContext`), answered `{}`; forwarding it into the next model turn is a later stage |
| `ui/resource-teardown` (host → View) | Sent when the widget leaves `live` (answer awaited up to 2 s) or the element is removed (0.5 s). From then on View requests other than `ui/initialize`/`ping` get `-32002` |
| `ping` | `{}` |
| anything else | `-32601` |

`hostContext`: `theme` (`light`/`dark` from `data-theme`), `styles.variables` (MCP Apps names
mapped from `--cr-*`: `--color-background-primary` ← `--cr-bg`, `--color-text-primary` ←
`--cr-text`, `--font-sans` ← `--cr-font-ui`, … see `MCP_APP_STYLE_TOKENS`), `displayMode`,
`availableDisplayModes`, `containerDimensions`, `locale`, `timeZone`, `platform: "web"`,
`deviceCapabilities`, `safeAreaInsets` (CSS `env(safe-area-inset-*)`), `toolInfo`.

Error codes: `-32001` refused (tool not visible to the app, no composer), `-32002` the View is no
longer live, `-32602` invalid params, `-32603` internal.

### `POST /api/chat-widgets/:id/tools-call`

Body `{ chatId, name, arguments }` with CSRF and the `X-Cretli-Widget-Token` header bound to
`(chatId, widgetId)`. The server is the authority:

1. The token must match an open sandbox session for `(chatId, widgetId)` (else 403
   `widget_token_invalid`), and the instance must exist in that chat, be `mcp-app` and `live`
   (else 404 / 409).
2. The instance's `server_id` must still be on the UI allowlist (else 403
   `server_not_allowlisted`) and the per-widget `tools/call` rate limit must not be exceeded
   (else 429 `tool_call_rate_limited`).
3. The tool must be in the cached catalog of the instance's `server_id` (404) and its
   `visibility` must include `app`; no declared list means the MCP Apps default
   `["model", "app"]` (else 403 `tool_not_visible_to_app`).
4. The chat must have a live MCP execution context (the running agent session), which supplies
   workspace and mode; otherwise 409 `mcp_context_unavailable`. The call then goes through
   `callContextTool` (server policy, Plan mode and the access log apply).
5. The View gets only `{ content, structuredContent?, isError? }`. Every call is recorded in the
   widget audit log with confidential arguments redacted.

## Threat model

Builtin tools reachable from custom packages and app embeds (`tools/call`) are limited by
`lib/chat-widgets/custom/tool-scope.js`: a deny-by-default allowlist, the widget's workspace
pinned server-side from the chat record (arguments that select another workspace, folder, chat or
`scope: "all"` are refused, other names are rejected as unknown parameters), strict validation
against the tool's input schema before the handler, mutating tools only in an Agent-mode chat (consent never lifts Plan
or Ask), and a 512 KiB result cap. Details: [chat-widgets.md](chat-widgets.md#tools-from-widgets).

Code: `lib/chat-widgets/security/` (`index.js` trust gate, `settings.js` allowlist and limits,
`consent.js` shared trust-consent registry, `consent-routes.js` HTTP routes, `sessions.js`
per-widget tokens, `limits.js` rate limiter, `audit.js` audit log),
`lib/chat-widgets/sandbox-proxy.js` (CSP, `Permissions-Policy` and `tools/call` gates),
`app_front/features/chat/widgets/sandbox/mcpAppSecurity.js` (message validation, front audit
buffer, session interpretation, fullscreen guard) and
`app_front/features/settings/chatWidgetSecuritySettings.js` (Settings UI).

The same trust gate, consent registry, session tokens, limits and audit log cover every sandboxed
widget type: `mcp-app` (built-in resolver), `app` in `embed` mode and `custom:<id>` (which plug in
via `registerTrustResolver` on `getWidgetSecurity()`).

### Trust gate before framing

`cr-mcp-app` never mounts `/sandbox-proxy` before calling
`POST /api/chat-widgets/:id/sandbox-session` with `{ chatId, resourceHash, csp, permissions }`.
The server evaluates five checks in order:

1. **Resolver**: a registered trust resolver for the widget type identifies `{ kind, subject,
   resourceHash, htmlBytes }` (no resolver → `unsupported`).
2. **MCP server UI allowlist**: stored in `data/chat-widget-security.json` (`uiServers`), **empty
   by default**. An `mcp-app` server outside the allowlist gets `{ ok: false, status:
   'not_allowlisted' }` and the host renders a text fallback instead of an iframe. Only a human UI
   caller may edit the allowlist (`PUT /api/chat-widget-security/allowlist`); removing a server
   immediately revokes all open sandbox sessions for that server.
3. **HTML size limit**: View HTML must not exceed `maxHtmlBytes` (default 2 MiB, clamped to
   1 KiB–2 MiB). Oversized HTML returns HTTP 413 `widget_html_too_large` and a readable error.
4. **CSP & permissions consent**: if the normalized CSP declares any external domain or any
   browser permission is requested, the trust-consent registry must hold an active grant for the
   exact `{ kind, subject, hash }`. Otherwise the server either returns `denied` or opens a
   `consent` widget (`kind: 'widget_trust'`, `createdBy: 'server'`, `meta/chatWidget` history
   record, `chatWidgetChanged` WS frame) and answers `consent_required` + `consentId`.
5. **Active widgets per chat**: opening a session must stay within `maxActivePerChat` (default 8,
   clamped to 1–32). Exceeding it returns HTTP 429 `too_many_active_widgets`.

Only when all five checks pass does the server open a session and return `{ ok: true, token, csp,
permissions, limits }`. The host builds the `/sandbox-proxy` URL strictly from the server-returned
`csp` and `permissions`, never from unvalidated client state.

### CSP and permissions

- **Exact CSP from `_meta.ui.csp`**: `buildSandboxCsp` generates the HTTP `Content-Security-Policy`
  header on `/sandbox-proxy` exclusively from the normalized declared lists (`connectDomains`,
  `resourceDomains`, `frameDomains`, `baseUriDomains`). When `connectDomains` is empty,
  `connect-src 'none'` is emitted, blocking all outbound `fetch`/XHR/WebSocket requests.
- **No self-origin or loopback bypass**: `normalizeDeclaredCsp` accepts only plain `http(s)`
  origins (up to 32 per list) and strips Cretli's own host origin, `localhost`, `*.localhost` and
  loopback/private IP literals so a View cannot declare Cretli or local services in its CSP.
- **Permissions only after declaration and consent**: only the known capabilities (`camera`,
  `microphone`, `geolocation`, `clipboardWrite`) are accepted. Unlisted permissions are dropped;
  `/sandbox-proxy` emits a matching `Permissions-Policy` header and `cr-mcp-app` sets the iframe
  `allow` attribute solely for granted permissions.
- **Fullscreen guard**: `ui/request-display-mode: fullscreen` is refused when the widget is not
  `live`. When `live`, it requires active user interaction (`navigator.userActivation.isActive`)
  or explicit confirmation in a host `cr-dialog`. Fullscreen overlays always display a persistent
  origin bar identifying the View source and use the `--cr-z-overlay` stacking token.

### Shared consent registry (`{ kind, subject, hash }`)

`lib/chat-widgets/security/consent.js` stores decisions in `data/chat-widget-consents.json`
(atomic writes, up to 500 records, 30-minute timeout for unanswered cards, max 10 pending cards
per chat):

- **Key**: `{ kind, subject, hash }` where `kind` is `mcp-app | app | custom`, `subject` identifies
  the widget source (for `mcp-app`: `<serverId> <resourceUri>`; for a custom package
  `workspace <real workspace dir> <id>` or `global <id> workspace <dir of the workspace it is shown
  in>`, plus a separate `… tools` subject for its mutating tools; for app tools `widget <workspace> <appId>`), and `hash` is SHA-256 over the
  canonical JSON of `{ resource: resourceHash, csp, permissions }` (custom packages: the
  all-files package hash is the resource; app tools: the canonical `{ port, path, permissions }`).
- **Custom packages always need a consent** (`alwaysConsent` of their trust resolver), even
  without declared domains: repository content is untrusted code. Their capabilities (CSP) come
  from the manifest on the server, never from the host request.
- **Re-consent on hash change**: changing the View HTML or widening its declared CSP/permissions
  produces a new `hash`. Any prior `allow` or `once` grant becomes stale and the user is prompted
  again with a notice that the resource or capabilities changed. `mcp-app` and `app` keep one
  record per subject (the new decision replaces the old one). The `custom` kind keeps one record
  per `(subject, hash)` (newest 8): an older approved package version stays valid while its own
  record exists, because it is served from its own approved snapshot; revoking a record ends only
  the sessions of that version.
- **Decisions**: `allow` persists for that exact hash; `once` is in-memory for the current chat
  and hash only (cleared on restart); `deny` persists so a refused View stays blocked until
  revoked.
- **Human-only answers and revocation**: `POST /api/chat-widget-security/consent/:id` and
  `DELETE /api/chat-widget-security/consents/:id` require a human UI caller (not an agent session,
  widget token or MCP-integration token). Revoking a consent in Settings immediately kills all
  open sandbox sessions for that subject.

### Per-(chat, widget) session tokens

Every allowed sandbox session issues a random 256-bit token (`X-Cretli-Widget-Token`), stored in
memory only as its SHA-256 digest and verified in constant time (`timingSafeEqual`).

- Bound strictly to `(chatId, widgetId)` — cannot be replayed across widgets or chats.
- Rotated on reopen; deleted on `DELETE /api/chat-widgets/:id/sandbox-session`, widget teardown,
  idle expiry (30 minutes), allowlist removal, consent revocation or server restart.
- The View runs in an opaque origin (`sandbox="allow-scripts allow-forms"`, no
  `allow-same-origin`) and never receives the Cretli session cookie or `localStorage`; only the
  host page attaches `X-Cretli-Widget-Token` when forwarding `tools/call` and audit batches.

### App proxy (`app` widgets in `embed` mode)

A registry app is framed from `/widget-proxy/<instance>/...` (`lib/chat-widgets/app-proxy.js`),
directly in the chat host with the same sandbox flags. Its trust resolver (`resolveAppEmbedTrust`)
needs no consent (no declared domains or permissions), so the gate applies the per-chat limit and
issues the session token that `POST /api/chat-widgets/:id/app-proxy` requires. The proxy reaches
only `127.0.0.1:<widget.port>` of an `http` port, strips Cretli credentials both ways, adds the
`buildSandboxProxyCsp` policy with the instance path as the only own-origin source plus a CSP
`sandbox` directive, refuses traversal and off-app redirects, caps response size and open
instances with the limits below, and audits every denial. Details:
[apps-and-ports.md, Chat widget](apps-and-ports.md#chat-widget).

### Limits and message validation

| Limit | Default | Range / behaviour |
| --- | --- | --- |
| View HTML size (`maxHtmlBytes`) | 2 MiB | 1 KiB–2 MiB; HTTP 413 `widget_html_too_large` |
| Active sandbox widgets per chat (`maxActivePerChat`) | 8 | 1–32; HTTP 429 `too_many_active_widgets` |
| `tools/call` rate (`toolCallsPerMinute`) | 30 / min / widget | 1–600; HTTP 429 `tool_call_rate_limited`, JSON-RPC `-32003` |
| View → host JSON-RPC message (`MAX_VIEW_MESSAGE_CHARS`) | 512 KiB | Malformed/oversized messages rejected with `-32600` before reaching the bridge |
| Front audit batches | 120 / min / widget, max 50 entries/batch | HTTP 429 `audit_rate_limited` / 400 `invalid_audit_batch` |

All limit breaches return a structured, readable error to the host or View instead of hanging.

### Audit log without confidential fields

`lib/chat-widgets/security/audit.js` writes JSON Lines to `data/chat-widget-audit.jsonl` (rotated
at 2 MiB to `.1`):

- **View ↔ host messages** (`POST /api/chat-widgets/:id/sandbox-audit`): the host buffers and
  sends metadata only (`dir`, `method`, `kind`, `outcome`, `code`, `bytes`) — never message
  params, results or text bodies.
- **Server-side events** (`sandbox/session`, `sandbox/consent`, `tools/call`): recorded directly
  on the server. For `tools/call`, arguments are passed through `redactConfidential(args,
  inputSchema)` before logging: any field whose JSON Schema sets `writeOnly: true`,
  `format: "password"`, `x-confidential: true` or `confidential: true`, or whose key name matches
  credential patterns (`password`, `secret`, `token`, `apiKey`, `authorization`, `cookie`,
  `credential`, `privateKey`, `sessionId`, `otp`, `pin`, `cvv`), is replaced with `"[redacted]"`.
  Redacted arguments larger than 2 KiB are replaced with `{ truncated: true, bytes }`.

### Tests

`tests/mcp-app-bridge.test.js` (bridge and host model), `tests/mcp-app-sandbox-proxy.test.js`
(CSP, host check, sidecar route, `tools-call` gates), `tests/chat-widgets-security.test.js`
(consent registry, CSP/permissions, F7 stripping, allowlist/limits, rate limiter, sessions, audit
redaction and rotation), `tests/chat-widgets-security-routes.test.js` (trust gate, human-only
allowlist/consent routes, token binding, limits, resolver pluggability),
`tests/chat-widgets-security-front.test.js` (message validation, metadata-only audit buffer,
session response mapping, fullscreen F2 guard, Settings allowlist model) and
`tests/e2e/mcp-apps.spec.js` (real proxy and sidecar routes: opaque-origin isolation, bridge
handshake, `size-changed`, `ui/message`, `tools/call`, `ui/open-link`, display mode, theme/locale
sync, blocking a domain outside CSP, text fallback for a non-allowlisted server, and re-consent
when the resource hash changes).
