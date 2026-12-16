# MCP Apps spike: `ui://` end to end on one tool

Spike for leaf 4 of "Chat widgets" (todo `71953f5d`). It proves the chain
`tools/list _meta.ui.resourceUri` → `resources/read` (`text/html;profile=mcp-app`) →
sandboxed iframe on a separate origin → `ui/initialize` → `ui/notifications/tool-result`
on one tool. It also records the decisions the following leaves (5, 6, 7, 11) build on.

The prototype code is throwaway and is **not** in this repository. It ran from
`/tmp/cretli-mcp-apps-spike/proto/`. Its essential parts are quoted below.
Code references are to this tree at the leaf base commit `0e5806cc3`.

## 1. Spec version

**Decision: implement the stable MCP Apps spec `2026-01-26`. The View-facing protocol
version Cretli answers in `ui/initialize` is `"2026-01-26"`.**

Checked on 2026-11-28 (npm registry and `modelcontextprotocol/ext-apps` on GitHub):

- The only dated spec is `specification/2026-01-26/apps.mdx` (Stable). The other spec is
  `specification/draft/apps.mdx` (Development). There is no published `2026-07-28` version.
  The plan's "2026-07-28" can only mean the draft, so this note compares against the draft.
- Both `@modelcontextprotocol/ext-apps` 1.7.4 and 2.0.4 (latest) export
  `LATEST_PROTOCOL_VERSION = "2026-01-26"`. The 1.x → 2.x major bump is about the SDK, not
  the spec. 2.x has peer dependencies on the split `@modelcontextprotocol/client|core|server ^2`.
  1.7.x has a peer dependency on `@modelcontextprotocol/sdk ^1.29`, which matches Cretli's
  installed `@modelcontextprotocol/sdk` 1.32.2. If we ever take the package (we do not need
  to, see below), take **1.7.x**.
- The MCP core protocol version is a separate thing. SDK 1.32.2 and core 2.4.0 both have
  `LATEST_PROTOCOL_VERSION = '2025-11-25'`. The extension rides on any core version that has
  `capabilities.extensions` (SEP-1724). SDK 1.32.2 already accepts and sends it (verified, §7).

Draft changes that matter to us (`diff` of the two `.mdx` files):

| Area | 2026-01-26 (stable) | draft | Effect on Cretli |
| --- | --- | --- | --- |
| Framing | A web host MUST use a sandbox proxy (double iframe, `sandbox-proxy-ready` / `sandbox-resource-ready`) | Framing is free. Single or double iframe are both non-normative examples. Hard rules: different origin; iframe flags `allow-scripts allow-same-origin`; a document **served by a server the host controls** with CSP **headers**; no messages before `initialized` | Build the double iframe (stable). It also meets every draft rule, so we stay forward compatible. The View SDK does not care about framing. |
| `UIResourceMeta` location | on the `resources/read` content item | on the content item **or** the `resources/list` entry; the content item wins | Leaf 5: read both, prefer the content item. |
| CSP default | listed (no `object-src`) | adds `object-src 'none'` | Always send `object-src 'none'` (we do, §4). |
| Bidirectional tools | View → host `tools/call` | adds host → View `tools/call` / `tools/list` (app-registered tools), `sampling/createMessage`, `ui/download-file`, view-initiated teardown | Out of scope for leaf 6; answer `-32601` for anything not implemented. |

## 2. Capability negotiation in `initialize`

**Decision: Cretli's MCP client advertises the extension in `initialize` for every external
server:**

```js
new Client(
  { name: 'cretli', version: '0.4.0' },
  { capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } } },
);
```

- Where: `lib/mcp/mcp-runtime.js:446` (`connectExternal`), the only place Cretli builds an
  external MCP `Client`. Pooled connections, cold catalog fetches (`listTools`,
  `mcp-runtime.js:593`), diagnostics (`testMcpServer`, `:654`) and calls (`callTool`, `:706`)
  all go through it. Leaf 5 owns this change.
- Servers SHOULD register UI tools only when the client advertises `mimeTypes` that include
  `text/html;profile=mcp-app` (`getUiCapability` in ext-apps). Without the capability many
  servers hide `_meta.ui`, so this line is required.
- Advertise it always, also for harnesses that cannot render yet. The cost is only extra
  `_meta` on tool definitions, and the catalog is shared across harnesses
  (`rememberSharedMcpToolCatalog`), so per-harness negotiation would split the cache.
- **Not here:** `scripts/cretli-mcp.js:125-135`. That is the managed bridge acting as a
  *server* for the harness. Its `initialize` reply is about the bridge's own capabilities and
  needs no `ui` entry. Codex, Claude and SDK never talk to external servers themselves;
  they go through this bridge (`lib/mcp/adapters/{codex,claude,sdk}-adapter.js`:
  `callControl: 'bridge'`; `lib/mcp/mcp-session.js:363-376`).
- The built-in Cretli MCP (`kind: 'builtin-cretli'`) has no `ui://` resources. Native widgets
  go through `widget_show` (see [chat-widgets.md](chat-widgets.md)).

## 3. HTML size limit

**Decision: cap the `resources/read` HTML at 2 MiB (UTF-8 bytes of `text`, or the decoded
length of `blob`), measured on the server right after `resources/read`. Log a warning above
1 MiB. Above the cap, the tool call gets no `ui` and a warning is logged. Leaf 5's acceptance
criterion "HTML over the limit = no `ui` + warning" uses this cap. Make it one constant
(`MCP_APP_HTML_MAX_BYTES`) so leaf 7 can tune it.**

Measured in the prototype (`Buffer.byteLength(html, 'utf8')`, `zlib.gzipSync`):

| View | bytes | gzip | JSON-RPC message (`JSON.stringify({ html })`) |
| --- | --- | --- | --- |
| Vanilla JS View with the official ext-apps 1.7.4 App SDK inlined (`app-with-deps.js`, which is what `vite-plugin-singlefile` examples produce) | 338,633 | 79,485 | 349,552 |
| For scale: `react-with-deps.js` alone | 339,080 | – | – |

So the baseline cost is about 340 KB for the SDK alone, and a realistic React example is
roughly 0.4–1 MB. 2 MiB leaves headroom without making a single chat event heavy. The HTML is
never stored in history or widget props (4 KiB props limit, `lib/chat-widgets/registry.js:3`).
It goes to a sidecar, the same pattern as `tool-result-images.ts`. The front then fetches it
by reference and passes it to the proxy in one `postMessage`. A 350 KB structured clone is
cheap, so the one-message size needs no extra limit.

## 4. Separate origin for the sandbox

**Decision: a second listener on its own port (`CRETLI_SANDBOX_PORT`, default `PORT + 1`).
It is bound to exactly the same hosts as the main server (`listenOnHosts`,
`lib/bind-host.js:83-105`, called from `server.js:987`). It serves only `/sandbox-proxy` and
its static script. It has no API routes and no auth, and it ignores cookies. The front
derives the sandbox origin from its own `location`:
`${location.protocol}//${location.hostname}:${sandboxPort}`. That makes it work the same
for `127.0.0.1`, `localhost`, a LAN IP, or `CRETLI_LAN_HOST`.**

Why a port and not a hostname: a different port is a different origin, so DOM, `localStorage`
and `postMessage` are isolated. A hostname scheme (`sandbox.localhost`, `*.nip.io`) does not
work on LAN without DNS that Cretli does not control. A same-host port is the only thing that
works for every bind mode.

What a port does **not** isolate, and how we handle it:

- **Cookies are not port-scoped, and both ports are the same *site*.** The Cretli session
  cookie is `HttpOnly; SameSite=Lax`, or `SameSite=None; Secure` under HTTPS
  (`lib/auth.js:552-562`). So it is sent to the sandbox port, and with HTTPS also on
  cross-site requests. Mitigations:
  1. The sandbox listener never reads cookies or sessions.
  2. **The View runs in an inner iframe with an opaque origin** (`sandbox="allow-scripts
     allow-forms"`, *without* `allow-same-origin`). Its requests count as cross-site, it has
     no storage, and it cannot read the proxy origin.
  3. The View's CSP has `connect-src 'none'` and `form-action 'none'` unless declared.
  4. Cretli's state-changing routes already need CSRF (global `requireAuth`, see
     [chat-widgets.md](chat-widgets.md#secret-request)).

  Only the outer proxy frame (trusted Cretli code) gets `allow-scripts allow-same-origin`, as
  the spec requires.
- **Per-resource CSP must be an HTTP header on the proxy document.** A `srcdoc` inner frame
  inherits the proxy's policy, and a `<meta>` CSP can only tighten it. So the proxy URL
  carries the resource's CSP input (`/sandbox-proxy?host=<origin>&csp=<declared domains>`).
  The server builds the header from it: the spec's restrictive default plus declared
  `connectDomains`/`resourceDomains`/`frameDomains`/`baseUriDomains`, `object-src 'none'`,
  and `frame-ancestors <host origin>`. Leaf 7 owns validation of the declared domains.
- **`host` parameter check:** the proxy answers 403 unless the `host` origin's hostname
  equals the sandbox request's `Host` hostname and its port is the main Cretli port. With
  LAN this allows each reachable address without a configured list. The spike checked it
  against a fixed origin (`curl` gave 403 for `host=http://evil.example`).
- **HTTPS:** when Cretli serves TLS (`useHttps`, `server.js:333-339`), the sandbox port must
  serve TLS with the same certificate. Otherwise the iframe is blocked as mixed content.
- **LAN:** `assertLanSetupGuard` (`lib/bind-host.js:124`) needs no change because the sandbox
  port exposes no state. Port exposure (`port_expose`, Windows/WSL forwarding) must cover the
  second port too. `docs/apps-and-ports.md` and `net_env` should list it (leaf 7/12).

Spike evidence: host `http://127.0.0.1:47811`, sandbox `http://127.0.0.1:47812`. The proxy
response header was:

```
Content-Security-Policy: default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' data:; connect-src 'none'; frame-src 'self' about:; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors http://127.0.0.1:47811
```

Proxy shell (essential part, `/tmp/cretli-mcp-apps-spike/proto/sandbox-proxy.js`):

```js
window.addEventListener('message', (event) => {
  const msg = event.data;
  if (event.source === window.parent && event.origin === HOST) {
    if (msg.method === 'ui/notifications/sandbox-resource-ready') {
      inner = document.createElement('iframe');
      inner.setAttribute('sandbox', msg.params.sandbox || 'allow-scripts allow-forms'); // opaque origin
      inner.srcdoc = msg.params.html;
      document.body.appendChild(inner);
      return;
    }
    if (String(msg.method || '').startsWith('ui/notifications/sandbox-')) return;
    if (inner) inner.contentWindow.postMessage(msg, '*'); // opaque target needs '*'
    return;
  }
  if (inner && event.source === inner.contentWindow) {
    if (String(msg.method || '').startsWith('ui/notifications/sandbox-')) return;
    window.parent.postMessage(msg, HOST);
  }
});
window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/sandbox-proxy-ready', params: {} }, HOST);
```

Leaf 6 should not accept `msg.params.sandbox` from the host message unless it is a subset of
the default flags. In the spike that override path is only a placeholder.

## 5. Leaf 6 sandbox host vs. leaf 1 instance contract

**Decision: the lifecycle and storage of the leaf 1 contract work unchanged
(`{ id, chatId, type, props, state, createdAt, expiresAt?, createdBy, resolution? }`,
`live → done | expired`, `chatWidgetChanged` with ids only). The `mcp-app` *type entry*
does not work unchanged and must change:**

1. **Props are not enough.** `mcp-app` has only `resource_uri`
   (`lib/chat-widgets/registry.js:27`). A `ui://` URI is only unique within one MCP server,
   and the host also needs the tool input and result of *one* call. Change the props to
   `{ server_id, resource_uri, call_id }`. All three are short references, so this fits the
   "props are references, never snapshots" rule and the 4 KiB limit. The HTML (sidecar
   reference + sha256), the tool input and the raw `CallToolResult` stay server-side. The
   host reads them over an authenticated route such as `GET /api/chat-widgets/:id`
   (enrichment through the existing `syncItem` hook, the same way `consent` does it), never
   from props.
2. **Make `mcp-app` `serverOnly`.** Today `widget_show` can create an `mcp-app` instance with
   any `resource_uri`, because it has no `serverOnly` flag, unlike `consent` and
   `secret_request`. A model must not make Cretli render arbitrary server HTML. The server
   creates the instance (`createdBy: 'server'`) when a tool call yields `ui`, and records it
   with the `meta/chatWidget` path or the `ui` field on the `tool_call` event (leaf 5).
3. **`state` meaning:** `live` while the View may still talk to the host (`tools/call`,
   `ui/message`). `done` after `ui/resource-teardown` or when the chat turn ends. `expired`
   when the sidecar HTML is gone or the server catalog no longer has the tool. `resolution`
   stays unused for `mcp-app` (no decision outcome).
4. Per the v3 correction, the same host renders `app` with `view: 'embed'` and
   `custom:<id>`. Those types already reference their source by id, so they need no change
   beyond what leaves 9 and 10 define.

## 6. How the raw tool result (and `_meta.ui`) reaches Cretli per harness

Main finding: in MCP Apps, `resourceUri` lives on the **tool definition** (`tools/list`
`_meta.ui.resourceUri`, legacy flat key `_meta["ui/resourceUri"]`), not normally on the call
result. The result is a plain `CallToolResult` (`content`, `structuredContent`, optional
`_meta`). So Cretli has to keep the definition metadata *and* match it to the call.

| Path | Definition `_meta` | Call result | Where it is lost today |
| --- | --- | --- | --- |
| Catalog (all harnesses) | **dropped**: `fetchAllTools` keeps only `name`, `description` and `inputSchema` (`lib/mcp/mcp-runtime.js:396-401`) | – | Spike: the raw `tool._meta` was `{"ui":{"resourceUri":"ui://get-time/mcp-app.html"},"ui/resourceUri":…}`, but the Cretli-shaped row had `hasMeta: false`. |
| Managed (`llm-tool-loop.ts`: openrouter, mistral, zai, mimo) | as above | `callTool` returns `{ ok, output, raw }` (`mcp-runtime.js:761`; builtin `:731`) | `tool-executor.ts:197-207` returns only `{ ok, output, error }`, and `llm-tool-loop.ts:295-303` emits `result: { output, ok }`. So `raw` is dropped twice. Spike: the managed event result was `{"output":"2026-11-28T21:12:29.100Z","ok":true}`, so `structuredContent` was lost. |
| Bridge harnesses (Codex, Claude, SDK; `callControl: 'bridge'`) | as above (the bridge catalog comes from the same rows) | The server sees the full raw result at `lib/routes/mcp-routes.js:395-411` and spreads `...result.raw` into the response. `scripts/cretli-mcp.js:41-48` (`mapBridgeToolResult`) passes `content` / `structuredContent` / `_meta` on to the harness, **except when the output was compressed** (`compressed === true` → text only). | The server-side raw result has no link to the harness's later `tool_call` event. Codex: `codex-event-normalizer.ts:116-121,152-159` keeps the result object (`structuredContent` → `structured_content`, other keys via `...rest`). Whether the Codex SDK/app-server item carries the result `_meta` is **unverified**. Claude: `stringifyClaudeToolResult` (`claude-event-normalizer.ts:379`, used at `:435`) flattens to text. |
| Plugin harnesses (opencode, codebuddy, deepseek, qwen, antigravity) | – | – | Support-table rows in leaf 11. Not examined in the spike. |

**Decision for leaves 5 and 11:** attach `ui` **on the Cretli server, where the call passes
through**, not in harness normalizers:

- Keep `_meta.ui` (and `visibility`) in catalog rows (`mcp-runtime.js:396-401`). Resolve the
  URI as `result._meta.ui.resourceUri ?? def._meta.ui.resourceUri ?? def._meta['ui/resourceUri']`.
- Managed: carry `raw` through `tool-executor.ts:203` and `llm-tool-loop.ts:301` into
  `buildToolCallEvent` (leaf 5).
- Bridge: at `mcp-routes.js:395`, record `{ chatId, server, tool, args hash, ui }` in
  `mcp-execution-registry.js`. Each normalizer then matches its `tool_call` event to that
  record (leaf 11, which owns the parallel-call matching risk). Compression must never strip
  the `ui` decision, because `ui` is decided server-side before compression.

## 7. What ran, results, decisions

Scratch directory `/tmp/cretli-mcp-apps-spike/` (outside the repo, no new dependencies):

- `pkg/`: `npm pack` of `@modelcontextprotocol/ext-apps` 1.7.4 and 2.0.4 (inspected, not
  installed). `spec/`: `stable.mdx` and `draft.mdx` from GitHub.
- `proto/server.mjs`: an MCP server equivalent to ext-apps `examples/basic-server-vanillajs`
  (`get-time`), written by hand on Cretli's installed SDK 1.32.2. Tool `_meta.ui.resourceUri`
  plus the legacy flat key; resource `ui://get-time/mcp-app.html`
  (`text/html;profile=mcp-app`). The View inlines the **official ext-apps 1.7.4 App SDK** and
  uses `ontoolinput` / `ontoolresult`.
- `proto/host.mjs`: the "Cretli server". It uses the same `Client` constructor as
  `mcp-runtime.js:446` plus the extension capability, then runs `listTools`, `callTool`,
  `readResource` and the size measurement. It starts two listeners: the host page
  `127.0.0.1:47811` and the sandbox proxy `127.0.0.1:47812` (with the CSP header above).
- `proto/host-page.js`: the "Cretli front". It is a minimal bridge (proxy-ready →
  resource-ready, answers `ui/initialize` with `protocolVersion: "2026-01-26"`, `hostInfo`,
  `hostCapabilities`, `hostContext`; after `initialized` sends `tool-input` and then
  `tool-result`; applies `size-changed`).
- `proto/sdk-handshake.mjs`: runs the official App SDK in Node against the same host messages.

Results:

1. The server logged the negotiated capability:
   `{"extensions":{"io.modelcontextprotocol/ui":{"mimeTypes":["text/html;profile=mcp-app"]}}}`.
   SDK 1.32.2 sends it with no change.
2. `tools/list` → `_meta.ui.resourceUri = ui://get-time/mcp-app.html`. A Cretli-shaped catalog
   row loses it.
3. `resources/read` → `mimeType` matches, content-item `_meta.ui = { prefersBorder: true }`,
   338,633 bytes.
4. Official App SDK handshake: `view→host ui/initialize`, `host→view result#0`,
   `view→host ui/notifications/initialized`, `host→view ui/notifications/tool-input`,
   `host→view ui/notifications/tool-result`. The View received
   `structuredContent.time = 2026-11-28T21:12:29.100Z`, equal to the server result
   (`matchesServerResult: true`).
5. HTTP checks: host page 200; sandbox proxy 200 with the CSP header; wrong `host` → 403;
   `/api/settings` on the sandbox port → 404.
6. **Not done: an in-browser render and screenshot.** `browser_open http://127.0.0.1:47811/`
   was refused with `OUT_OF_SCOPE: navigation-blocked: Origin is not on the workspace
   allowlist`. The rules forbid starting our own Chromium. So the iframe pair (proxy-ready
   over real `postMessage`, opaque inner origin, `document.cookie` / `localStorage` probes
   that the View prints) is **not verified in a browser**. Post-integration step: the human
   allows `http://127.0.0.1:47811` (and `:47812`) for the workspace Browser, then runs
   `CRETLI_REPO=<repo> node /tmp/cretli-mcp-apps-spike/proto/host.mjs`, then
   `browser_open` + `browser_screenshot`. Leaf 6's Playwright e2e covers the same checks for good.

Decisions and next steps:

1. Target MCP Apps `2026-01-26`. Answer `ui/initialize` with that version. Read
   `UIResourceMeta` from the content item, then the list entry (draft-compatible).
2. Advertise `io.modelcontextprotocol/ui` with `mimeTypes: ['text/html;profile=mcp-app']` in
   `mcp-runtime.js:446` for every external server (leaf 5).
3. Keep `_meta.ui` + `visibility` in catalog rows (`mcp-runtime.js:396-401`). Filter
   `visibility: ["app"]` tools out of the model list at listing time (leaf 5).
4. HTML cap 2 MiB, warning above 1 MiB, one constant. HTML goes to a sidecar, never to history
   or props (leaf 5; leaf 7 tunes).
5. Sandbox on a second port of the same hosts (`CRETLI_SANDBOX_PORT`, default `PORT + 1`),
   proxy-only listener, double iframe. Inner View frame with an opaque origin. Per-resource
   CSP as a proxy **header**. `frame-ancestors` = the host origin. Same TLS as the main port
   (leaves 6 and 7).
6. `mcp-app` type: props `{ server_id, resource_uri, call_id }`, `serverOnly: true`.
   Input/result/HTML only through the authenticated read route (leaf 5 for the type, leaf 6
   for rendering).
7. Managed: carry `raw` through `tool-executor.ts` and `llm-tool-loop.ts` into
   `buildToolCallEvent` (leaf 5).
8. Bridge harnesses: decide `ui` at `mcp-routes.js:395` and register it in
   `mcp-execution-registry.js`. Normalizers match by call (leaf 11). Verify whether Codex
   items carry the result `_meta` (unverified here).
9. Use no `@modelcontextprotocol/ext-apps` dependency in Cretli: the host bridge is about 60
   lines (see `host-page.js`). If one is ever wanted, use 1.7.x, which matches SDK 1.x.
10. Post-integration: a screenshot in the built-in Browser after the origin is allowlisted (§7,
    result 6).
