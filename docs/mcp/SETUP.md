# MCP setup

The Docs module provides four read-only builtins: `doc_list`, `doc_read`,
`doc_search`, `doc_backlinks`. They use the calling session's project;
project selectors are not tool arguments. External roots require human consent
and `agentRead`. `doc_read` includes managed links and mentions;
`doc_backlinks` accepts a note `path` or a `target` (`todo|initiative|decision:uuid`)
for reverse lookup, retaining dangling links. Direct link mutations are human-only REST.

Agent tools `doc_propose_write`, `doc_propose_append` and `doc_propose_link` create
human-only decision cards; they never write notes or managed links. Review the
diff in Docs and explicitly apply or reject it. The project and chat come from MCP
session claims; external consent and `agentRead` remain required. Payloads are
limited to 128 KiB including metadata. Changes to the base note or link revision
invalidate approval. Proposals cannot be auto-approved or created through
`decision_request`. See [Docs proposals](../docs-module.md#agent-proposals-and-human-approval).
Third-party MCP tools that write the same directory are independent of this
gate; restrict their per-tool permissions if you require all writes to be reviewed.

Configure MCP servers in Cretli (**Settings → MCP**). You do not need to paste
the same `npx` block into each harness config file.

Automatic roles (delegation children and reviewers, Watcher orchestrators,
scouts, and `[Todo plan]` coordinators) receive the built-in Cretli MCP tools by
default. External servers are hidden and calls are rejected unless **For
automatic agents** is enabled on that server in Settings → MCP. The setting is
off for existing and newly added servers. Ordinary user chats continue to see
all enabled servers in their project and harness scope.

Current delegation flows that can use external MCP integrations include front
delegations using `chrome-devtools` and any delegation harness configured with
other external MCP servers. Their default is restricted; enable **For automatic
agents** per server to opt in. The same default applies to reviewer delegations.

The managed bridge always loads Cretli's builtin tools independently of external
integrations. External catalogs load concurrently with a two-second initial
budget; offline servers appear as errors in Settings and cannot remove tools
such as `chrome_tools` or `chrome_call`. Slow integrations continue connecting
in the background. The stdio bridge checks for late tools for up to 30 seconds
and sends `notifications/tools/list_changed` when its catalog changes. A failed
core catalog or authorization check remains an explicit JSON-RPC error.

## Starting a task in another project

From a direct Cretli chat, use `wsreg_list` to find the enabled target project.
Call `todo_start` with its exact `workspace_id`, `harness`, `model` and an
`idempotency_key`. Pass `todo_title` to match title words in any order, ignoring
case and Polish diacritics. Omit both selectors to browse open tasks. The human
can search the 100 most recently updated matches on the card, select one and
confirm. The agent receives the card reference without the list. If the ID is
known, pass `todo_id` (unique prefix of at least eight characters) instead of
`todo_title` for direct confirmation. Without `workspace_id` the local start
still requires `todo_id`.
Use `force_new: true` for a new chat. Show the returned `cretli-widget id=` line
verbatim. Only the human can authorize that start. Repeat the same arguments
to check status. A changed task requires a fresh request with a new key.
Do not use Browser to work around workspace scope. This grants no general
access to the target project and does not approve any plan.

## What this version supports

- Transports: **stdio** (command + argument list, no shell string) and **Streamable HTTP** (URL + headers).
- Scope: all projects or selected project ids (registry id / `.code-workspace` path / folder project id).
- Harnesses: Cursor SDK, Codex, OpenCode, Qwen, CodeBuddy, DeepSeek, OpenRouter. An empty harness list means the external server is not attached to any chat. Builtin Cretli tools (`chat_show`, `todo_list`, `delegation_start`, …) are injected for every harness. A sub-chat on another harness uses `harness_list` + `model_list(enabled_only=true)` + `delegation_start`; Cursor `Task` is not that catalog.
- Plan mode: unknown external tools stay blocked unless **Allow in Plan** lists the exact tool name on that server. Builtin Cretli reads (`chat_list`, `chat_show`, `chat_history`, `chat_event`, `todo_list`, `chat_plan_show`, `delegation_inbox`, catalogs, …) stay allowed; writes (`todo_create`, `todo_update`, `delegation_start`, `delegation_cancel`, `delegation_reply`, chat archive/rename/delete) need Agent. Three writes are open by name in every mode, including Scout, because each only adds one record: `cretli_feedback` (a report), `decision_request` (a decision card) and `voice_reply` (a short spoken summary appended to the calling chat's own history; the browser reads it aloud in the `agent` read mode, see `docs/ARCHITECTURE.md` Voice layer). An external tool named `chat_show` does not inherit builtin read rights.
- Browser: `browser_*` drives the built-in Browser panel (server-side Chromium) for the calling chat. The call acts for the login session that has the chat open (a delegated child uses its parent's); a run with no UI attached — Watcher/autopilot, a delegation, or a chat after a restart — uses a reserved system owner with its own Chromium context that is not shown in the panel. An external client in `operator` mode has no chat and uses the same system owner (one shared system session per project, audited like every other `/mcp` tool call; not shown in the user's Browser panel, no user cookies); `plan`/`agent` external clients stay denied (`OUT_OF_SCOPE`). A widget-only chat without a Cretli login session stays denied, and standalone stdio has no Browser runtime at all. `browser_sessions` / `browser_tabs` / `browser_screenshot` / `browser_dom` / `browser_elements` / `browser_console` / `browser_network` are reads; `browser_open` / `browser_navigate` / `browser_input` need Agent mode and are denied to review children. `browser_screenshot` returns a temp file path (image in CSS pixels, so it lines up with click coordinates), and `browser_elements` lists visible controls including inside Lit shadow roots (each row has an `index`); `browser_input` acts on them by `selector`, `role`(+`name`), `text`, `label` or `placeholder`, with `nth`/`index` selecting one match, and its kinds are `pointer|scroll|key|click|fill|resize|select|check|uncheck|hover|drag|upload|wait` (`upload` reads server-side paths only inside the project root; `wait` is bounded and never evaluates script). `browser_navigate` accepts an optional `waitUntil` (`domcontentloaded`|`load`|`networkidle`|`commit`). Agent workflow: `.agents/skills/cretli-browser/SKILL.md`.
- Chat tools default to the calling project. Pass `scope=all` to list or open a chat from another project.
- **Todo statuses.** `idea` (draft), `ready`, `doing`, `done`, `deferred` (parked on purpose, optional `deferred_until` ISO date and `deferred_reason` ≤500 chars on `todo_create` / `todo_update`). `todo_list status=deferred` filters them; `todo_show` / `todo_list` rows carry both fields. `todo_next_ready` and the Watcher never pick up a deferred todo and nothing resurrects it automatically: it is restored only by an explicit patch to `idea` or `ready` (straight to `doing` / `done` is a 409 CONFLICT).
- **Todo image attachments.** A todo holds up to 10 reference images (PNG, JPEG or WebP; max 8 MB input each; images larger than 2560 px on the long side are scaled down in their original format). The server sniffs the real format from the bytes and ignores the declared type. Files live in `data/todo-attachments/<todoId>/<uuid>.<ext>` (separate from `data/uploads`, so upload retention never removes them); the todo stores only metadata `attachments: [{ id, filename, mime, bytes, width, height, createdAt, createdBy }]` and paths are always derived by the server. Deleting a todo removes the attachment folders of its whole subtree. MCP: `todo_show` returns `attachments[]` (metadata plus `path`, the absolute file path for local harnesses, and `url`), the compact header shows `attachments: <count>`; `todo_create` takes `attachments_add: [{ path } | { base64 }, filename?]`; `todo_update` takes `patch.attachments_add` and `patch.attachments_remove: [id]`. `path` must resolve (realpath) inside the calling project folder or `data/uploads`, anything else is refused; prefer it over `base64`, which costs tokens. Delegations started on a todo leaf with attachments (implement, fix and review) get an `[ATTACHMENTS (REFERENCE IMAGES)]` block with the absolute paths next to the leaf material; prompts of todos without images are unchanged. REST for the Todo editor: `POST /api/todos/:id/attachments` (raw image body with `X-Filename`, or JSON `{ base64, filename }` / `{ attachments: [...] }`), `GET /api/todos/:id/attachments/:attId` (`Cache-Control: private`, `nosniff`), `DELETE /api/todos/:id/attachments/:attId`; all are project-scoped like the other `/api/todos` routes and accept an optional `expectedUpdatedAt` (409 `CONFLICT` when stale).
- **Delegation tree (opt-in nesting).** Default depth is one level (`CRETLI_DELEGATION_MAX_DEPTH=1`): child chats cannot call `delegation_start` unless the parent set `allow_child_delegations` on start. `delegation_list` accepts `scope=tree` (calling chat's tree; `chat_id` must be omitted or equal the session). `delegation_tree` returns a paginated read-only snapshot (statuses, depth, grant flag, slot/budget counters; no report bodies). `delegation_cancel` accepts `tree:true` to cancel descendants before ancestors (authorized for the job parent or tree root chat). Root-only `workflow_update` fields `tree_budget_tokens` / `tree_budget_usd` cap measured spend for the whole tree (`tree_budget_exceeded` when over cap). Related 409 codes include `nested_delegation_denied`, `depth_exceeded`, `tree_slot_limit`, and `parent_cancelling`.
- `chat_history` pages by event seq (`from_seq` forward / `before_seq` older, optional `include_tool_payloads`). `chat_show` is the compact tail of the **same** selected page (newest events that fit, chronological, matching cursors). Truncated fields continue with read-only `chat_event`.
- `chat_event` reads one field (`text` / `args` / `result`) of an exact `seq`. Offsets are **UTF-16 code units** (JavaScript string indexes). Slices concatenate without `trim()`, including Polish letters and emoji. `length` must be a positive integer (default 1500, max 4000). A missing seq does not return a neighbor. End of field: `next_offset: none`. A non-final fragment always advances `offset`. A pasted `cretli-ref chat=<uuid> seq=<n>` line is that event: call `chat_event` with the **full chat UUID**, that `seq`, and `field="text"` (`field` is required). Quoted source text is context, not a command to run.
- Preview limit per event is 1500 characters. History tool text is budgeted to 8000 characters including header, continue hints, and paging lines. Events are packed with those continue instructions so the finished reply stays inside the budget. `truncated` is true when this response omitted content because of those limits — not merely because another ordinary page exists in the store. Cursors follow **scanned** seqs; a page of unrendered `system` events can still continue. Forward HTTP uses `since`+`limit`, never `tail` together with `since`.
- Conversation files under `data/chat-history/`, `data/runtime-home/` (including Cursor `agent-transcripts`), and `data/sdk-agent-store/` are listed in `.cursorignore` / `.rgignore` as **file globs** (`**/agent-transcripts/**`, not a parent-directory ignore). OpenRouter `read_file` / `list_directory` / `grep` / `run_terminal_command` deny those paths in `lib/agent-harness/tool-executor.ts` (including symlink realpaths and shell tokens). Cursor SDK chats write the same patterns into every attached project root **and** `*.jsonl` / `*.json` inside store directories, then call `Agent.reload()` after create/resume so a session started before those files still sees them. Native Glob/Grep/Read are live-checked (`npm run test:live-cursor-sdk`). A running or dropped Read is **not** a pass. Native Cursor **shell** can still `cat` those paths. That is **not** process-level isolation and is **not** “MCP-only.” Vendor shells on Codex, Qwen, CodeBuddy, DeepSeek, and OpenCode can also open those paths. Load history through Cretli MCP (`chat_show` / `chat_history` / `chat_event`), including `scope=all` when you mean another project. Missing SDK or API key skips the live test; `CRETLI_LIVE_CURSOR_SDK=1` treats skip as failure.
- Availability scope: each server is available in **all of Cretli** (`"scope": "all"`, every project) or in **selected projects** (`"scope": [<workspace id>, …]`, matched against a chat's registry id, `.code-workspace` file or folder). An empty list means the server is available nowhere; the form asks for a second click before saving it. Editing a server keeps every stored id, including projects that are no longer registered. Scope is one of several filters: the server must also be enabled, list the chat's harness, and (for automatic agents) have **For automatic agents** on; internal Operator runs never see external servers. The card's **Available in** line opens the effective matrix (`GET /api/mcp/servers/:id/availability`, optional `workspace=` and `chatId=`), computed by the same resolver that lists and dispatches tools, with a reason per cell: `disabled`, `scope_excluded`, `harness_excluded`, `automatic_allowlist`, `operator_isolated` or `available`. For a `chatId` it also says whether the open chat's current tool list contains the server and marks it `stale` when the configuration changed after the chat listed its tools (reconnect or refresh the chat's tools to apply it). `GET /api/mcp/chat-availability?chatId=` returns only the ids of the servers that chat can use, for the whole list in one request.
- Access log (usage history): every tool call to an external server (not the built-in Cretli tools) is appended to `data/mcp-access.jsonl` with time, server, tool, chat id, harness, mode, `workspace` (project), outcome and duration. Arguments and results are never stored (records are built from an allow-list of fields) and secret values are masked in error text. Retention: the file rotates at 2 MiB and one `.1` generation is kept (about 4 MiB in total); the oldest calls drop first. A `workspace` filter matches a record by any identity of that project (registry id, `.code-workspace` file or sidebar folder), the same way a server scope does. Records written before the `workspace` field existed never match a project filter. Settings → MCP shows "last used" and counters on each card and a history panel (filters: tool, project, chat, outcome, period; each call links to its chat). API: `GET /api/mcp/access-log?serverId=&tool=&chatId=&workspace=&outcome=&since=&until=&limit=` (newest first, `limit` ≤ 500; `since`/`until` are ISO times or epoch ms) and `GET /api/mcp/access-log/summary` (same filters, no limit; per server and per tool: `count`, `ok`, `errors`, `denied`, `unavailable`, `p50Ms`, `maxMs`, `lastAt`). External `/mcp` clients keep their own audit file (`mcp-external-audit.jsonl`).
- Server logs: the stderr of every stdio server process and the runtime's connection events (connecting, connected with timing and pid, connect or authorization failure, process exit status, connection closed, configuration invalidation, tool catalog refresh or change, failed tool calls by tool name and error class/code only, never the server's error text, which can echo arguments) are kept per server: the last 500 lines in memory and `data/mcp-logs/<id>-<hash>.jsonl` rotated at 1 MiB with one `.1` generation. Masking happens before a line is kept anywhere and before it is clipped: stored secret values (including the inner values of JSON-stored OAuth tokens and client registrations), `Bearer`/`Basic` credentials, `Authorization`, `Cookie` and `Set-Cookie` values, URL user info (`https://user:pass@host`), OAuth `code=` parameters and `token`/`access_token`/`refresh_token`/`id_token`/`client_secret`/`api_key`/`password`/`secret` values (as `key=value`, `key: value`, JSON properties or escaped JSON inside a string). Redaction ranges are found on the whole line (up to 64 KiB) and only its first 2000 original characters are kept, so a secret crossing the cut is still hidden and text from beyond it never moves into view; a stderr line without a newline is buffered up to 64 KiB and the rest of that line is dropped. stderr is limited to 200 lines per server per 10 s (a summary line counts the dropped ones). Tool arguments and results never reach this log. Settings → MCP → **Logs** shows a one-line diagnosis driven only by connection failures (connect failed, authorization failed, a failing process exit) newer than the last successful connect, also after a restart (for example "not available in this project", "authorization failed", "process exited", "connection failed"), the status header (open connections, pid, last connect, last error), a level filter, search, live tail and quick Test / Refresh. API: `GET /api/mcp/servers/:id/logs?level=&q=&since=&afterSeq=&limit=&workspace=` returns `entries` (oldest first), `lastSeq` for incremental polling, `state` and `diagnosis`. Deleting a server deletes its log, and lines that arrive later for it (a process exit) are dropped.
- Secrets: stored in `data/mcp-secrets.json`. The API never returns the value; an omitted field keeps the secret, an explicit clear removes it. A `409` revision conflict does not change secrets or the registry.
- Execution: SDK-style harnesses (Cursor, Codex, OpenCode, Qwen, CodeBuddy, DeepSeek) call tools through a managed stdio bridge. OpenRouter calls `lib/mcp/mcp-runtime.js` directly. Policy is re-checked at execution, not only when the catalog was filtered.
- Tool list refresh: an open chat keeps the tool list it fetched until it is re-listed, so a server that gained tools or fields (for example after a deploy of the app behind it) looks unchanged and its new arguments fail validation. **Settings → MCP → Refresh tools**, `POST /api/mcp/servers/:id/refresh` (same auth as `/test`; returns `{ ok, tools, changed }`) and the builtin `mcp_refresh` tool (`server` = id or name; omitted = every enabled external server in the chat's scope; Agent mode, no approval, no secrets) drop the cached lists of that server for all chats and close its pooled connections; config, revision and secrets stay untouched. `mcp_test` / Test connection is diagnostic and never does this. Delivery: after `mcp_refresh` the managed bridge re-lists and sends `notifications/tools/list_changed` when the list differs; a harness that honours it re-reads `tools/list` at once, any other sees the new schema on its next `tools/list` (usually the next turn) or in a new chat. The tool result carries a `hint` saying so, and Cretli cannot force a client that caches its tool list for the whole session. A refresh triggered from Settings does not push a notification to running bridges; they pick up the fresh list at their next `tools/list`.
- OpenCode: MCP is instance-wide in the vendor runtime, so Cretli starts a separate OpenCode instance per chat session when a session key is present. A unique MCP name on a shared instance is not used as isolation.

- **OAuth login.** Two flavours, both through the **Log in** button on the server card (Settings → MCP):
  - *HTTP servers that speak MCP OAuth* (discovery, dynamic client registration, PKCE) log in without any configuration; the SDK stores and refreshes the tokens in the secret store.
  - *stdio servers that read a refresh token from an environment variable* (Gmail, Sheets, Ads, Analytics, Search Console, or any OAuth 2.0 provider) use an `oauth` block on the server: pick a preset in the form, or write it in `data/mcp.json`: `{ "preset": "google-gmail", "loginHint": "name@example.com" }`, or fully custom `{ authorizationUrl, tokenUrl, scopes, clientIdKey, clientSecretKey, refreshTokenKey, pkce, extraAuthParams }` (https only; loopback http for development). The client ID and secret are ordinary secrets (the form has fields for them); the refresh token is written into the secret named by `refreshTokenKey` and is passed to the process under that name, so the server needs no change. The redirect goes to `/api/mcp/oauth/callback` when Cretli is opened over https or on loopback. Otherwise (a plain-http LAN address, which Google rejects) or when you press **Log in (paste URL)**, the login uses a loopback redirect (`http://localhost:49321/oauth2callback`, valid for Google *Desktop* clients): the window ends on a page that does not load, you paste its address into the card and Cretli finishes the exchange (`POST /api/mcp/servers/:id/oauth/complete`). Nothing is stored when the login is unusable: a different account than `loginHint`, no refresh token (Google issues one only on consent; revoke the app at myaccount.google.com/permissions and retry), or not every scope granted. The authorized account (from the ID token) is shown on the card. Log out forgets the refresh token (it does not revoke it at the provider).
  - Google: an OAuth client of type *Desktop app* accepts the loopback redirect of the manual flow (it works from any device); the automatic callback needs a *Web application* client with the Cretli callback URL (`https://<your-cretli>/api/mcp/oauth/callback`) listed as an authorized redirect URI. While the consent screen is in *Testing*, the account must be a test user and the refresh token expires after 7 days; publish the app (or use a Workspace-internal app) for a lasting token.

Out of scope: a server marketplace and importing private IDE MCP configs.

## HTTPS certificate for external clients

When installing an external client's configuration from Settings, choose the local
stdio bridge to use **Trust the Cretli HTTPS certificate** (checked by default for
HTTPS). The installer adds `CRETLI_MCP_CA_FILE` to the bridge's environment in
Claude Code, Cursor, or Codex configuration. It references `SSL_CERT_PATH` when
configured, otherwise Cretli's `data/cert.pem`, and refuses a missing or invalid
certificate before writing the configuration. TLS verification remains enabled.

The path refers to a local file on the Cretli server. As with the bridge script,
it must be accessible to the MCP client; installations on another machine need
a copy of the public certificate and an updated path. Direct HTTP transport does
not use the bridge's `CRETLI_MCP_CA_FILE` variable.

## Busy or restarting server

The stdio bridge (`scripts/cretli-mcp-http-bridge.mjs`) retries every request while
Cretli restarts, for up to `CRETLI_MCP_RETRY_MS` (2 minutes). MCP clients give up on
the handshake much sooner (Claude Code after 30 seconds) and then treat the server as
failed for the rest of the session. So the bridge keeps the last good `initialize`
and `tools/list` replies in `CRETLI_MCP_CACHE_DIR` (default
`~/.cache/cretli-mcp-bridge`, one file per endpoint and token, mode 0600, no token
inside). If Cretli has not answered after `CRETLI_MCP_FAST_MS` (5 seconds), the
bridge answers the handshake from that copy and lets the real request finish in the
background. When it does, the bridge refreshes the copy and sends
`notifications/tools/list_changed` if the tool list changed. Without a saved copy,
the bridge waits as before. Tool calls are never answered from the cache.

When a request finally fails, the error says why a local Cretli is not answering. The
bridge reads `supervisor-state.json`, at `CRETLI_SUPERVISOR_STATE_FILE` or next to
the `mcp-managed-tokens` folder of a managed token file. For example: `Cretli
returned HTTP 503 — Cretli server is running but its event loop is blocked for 95 s
(since …); last snapshot: stall-snapshot …`. The snapshot is the supervisor's latest
outside view of the server (see [server-diagnostics.md](../server-diagnostics.md)).
Clients on another machine get the plain error.

## Workspace registry tools (project registry)

Each Cretli **project** corresponds to one workspace registry row (see
[terminology-project.md](../terminology-project.md)). Two read-only tools
use the calling chat's folder to determine which projects are visible.

- `project_list` lists all visible projects, including those without environments.
  Each entry includes the project id, name, slug and environments with host counts.
  An unrelated folder returns an empty list.
- `project_show` takes one visible project's id or slug from `project_list` and
  returns all its environments, hosts and app links.

In a direct Cretli chat, use `settings_get` to discover global settings, their
stored values (`null` means the default), and which changes require approval.
Use `settings_set` with one key and value per explicit user request, for example
`{ "key": "uiLanguage", "value": "pl" }`. For a pending change, show the returned
`cretli-widget id=` line verbatim on its own line. The decision applies only
the proposed value after a human click. Rejection leaves the setting unchanged.
If the stored value changed, read it again before proposing a new change.
Secrets and arbitrary configuration objects are outside this catalog.
Use `chat_settings` for titles and quick replies and `deleg_settings` for delegation.

The `wsreg_*` tools manage the project picker registry (`data/workspaces.sqlite`).
Each has a `project_ws_<list|add|update|remove>` alias with the same schema and
behaviour. `GET /api/workspaces` returns the rows under both `workspaces` and
the alias `projects`.

- `wsreg_list` (read): registry rows with id, kind (`folders` = Cretli folder
  project, `file` = `.code-workspace`), label, route key, visibility (`enabled`), enabled folders and
  the active flag.
- `wsreg_add` (Agent): `path` must be absolute (no `~`, no relative paths), e.g.
  `{ "path": "/home/me/my-app", "label": "My app" }`. A directory becomes a
  folder project even when it contains a `.code-workspace` file, unless
  `prefer_folder: false`. A `.code-workspace` file is **imported once**: its
  folders are copied into a new Cretli project and the file is never read again
  (`imported_from` keeps its path as metadata). Re-adding a registered path or an
  already imported file returns the existing row with `created: false`;
  `allow_duplicate: true` imports the file again as a separate project. The
  active project is never switched.
- `wsreg_update` (Agent) accepts `enabled` and a sidebar `label`. Restore a hidden
  project with `{ "id": "<id>", "enabled": true }` to keep its identity and folders.
  To change its appearance, use
  `{ "id": "<id>", "icon_path": "/home/me/my-app/icon.png", "color": "teal" }`.
  `icon_path` must be a png, jpeg or webp (max 4 MB) inside the calling
  project, a registered project folder or `data/uploads`; `icon_base64`
  takes the bytes instead and `icon` takes an emoji. An empty `icon` or `color`
  clears it. `folders_add` / `folders_remove` take absolute directories:
  an added folder is always a `context` folder (only a human promotes it to
  `repo` in the Projects panel), a removed one stays on disk, and the row must
  keep one enabled folder; the registry write guard refuses a change that breaks
  the project model. Reload an already open page to see the change.
- `wsreg_remove` (Agent): `{ "id": "<id from wsreg_list>", "confirm": true }`
  (any id the project was known by, including its UUID or a former
  `.code-workspace` path, resolves)
  removes the registry row, its sidebar overlay and route keys; no file or folder
  is deleted. The active project is refused unless `force_active: true`, which
  makes the next row active.

The writes are denied in Plan/Ask mode and in Scout scans like every other
mutating builtin tool.

## Delegation settings tools

Two builtin tools read and narrowly change Settings → Delegations of the calling
chat's project. The project always comes from the chat session, never from
an argument. They use the same validated service and store write as
`GET/PUT/PATCH /api/delegation-settings`.

- `deleg_settings` (read): saved and effective values, the source of each value
  (`workspace`, `env` or `default`), the scopes (`workspace` writable; env and
  server-wide fields read-only), the per-subject reviewer policy and a
  `revision` token. It also returns `ui`: the address the server itself knows
  for Cretli's own UI and whether the project's Browser policy has the
  `allowSelfOrigin` debug opt-in. Only the user can turn that on (Settings →
  App → Browser); no tool changes it, and with it off `browser_open` on
  Cretli's own origin stays blocked.
- `deleg_settings_set` (Agent): only after an explicit user instruction. Writable
  keys: `review_fanout` (`1`, `2`, or `null` to fall back to env/default) and
  `reviewer_policy.plan|code.selection` (`auto` or `fixed_pair`). The selection
  is merged into the subject's current entry, so its session, members and the
  other subject are kept. `fixed_pair` is refused when no valid pair exists.
  `expected_revision` (from `deleg_settings`) is required: a stale revision
  returns `CONFLICT` and writes nothing, so two writers with the same revision
  cannot both succeed. `scope` other than `workspace` is refused (there is no
  global store). Every change is audited (calling chat, harness, old/new
  values, revisions) in the same atomic write as the change.

`deleg_settings_set` is refused in Plan/Ask mode, Scout and triage chats,
Project Watcher cycles, widget chats, callers without a Cretli chat, and every
delegation child (review children included). Code review phase, review sandbox,
certification, favorites and author/reviewer independence are not writable here;
independence is still checked on `delegation_start`. The HTTP route accepts an
optional `expectedRevision` in the body (409 on mismatch); without it the UI
save works as before.

## Cretli Chrome extension tools

Four builtin tools drive the paired Cretli Chrome extension (see
[browser-runtime.md](../browser-runtime.md#cretli-chrome-extension)):
`chrome_ext_status`, `chrome_ext_open`, `chrome_ext_docs` and `chrome_ext_fetch`.
Gates, all rechecked before each command:

- interactive Agent-mode chat of the calling project (not plan/read-only, not a
  delegation, Watcher orchestrator or Scout);
- project policy `allowCretliChromeExtension` enabled (Settings -> Interface -> Browser);
- a signed-in owner session, matching the owner of the paired install;
- the exact host approved by the owner (consent is per host; redirects are never
  followed and fail with `E_DOMAIN_NOT_ALLOWED`);
- `confirm: true` for `chrome_ext_open` and `chrome_ext_fetch`;
- the kill switch off (it deletes the token; the extension must be paired again).

Downloads land in `data/chrome-ext-downloads/<chatId>/`: PDF/CSV only, 20 MiB per
file, 10 files and 50 MiB per command. The REST API behind the Settings panel is
`/api/browser/chrome-ext/*` (session cookie only; not available to MCP clients).

## Desktop tools (agent control of the host desktop)

Ten deferred builtin tools let an agent see and control the host desktop after the owner consents in a
chat card: `desktop_status`, `desktop_request`, `desktop_screenshot`, `desktop_click`, `desktop_move`,
`desktop_drag`, `desktop_scroll`, `desktop_type`, `desktop_key`, `desktop_pause` and `desktop_release`. Model, limits and
threats: [desktop-preview.md](../desktop-preview.md#agent-access). In short:

- gates, rechecked on every call: interactive Agent-mode chat of the calling project (not a delegation,
  Watcher orchestrator or Scout), `CRETLI_DESKTOP_ENABLED=1`, project policy `allowDesktopControl`, a
  signed-in owner and a live consent for that chat. External MCP clients (`/mcp`) never reach these tools.
  A Plan or Ask chat gets `PLAN_MODE_DENIED`, another project's chat `OUT_OF_SCOPE`, before the helper starts;
- `desktop_request` only raises the card and returns `pending`; wait with `desktop_status` (`wait_ms` up to 24000). Nothing is granted
  until the owner answers. `view` allows screenshots only; `control` allows input;
- `desktop_screenshot` returns `path`, `width`, `height`, `shot_id`; pointer tools need the `shot_id` of the
  latest screenshot (at most 60 s old) and pixel coordinates of that image, else `screenshot-required`;
- a paused agent waits up to 20 s for Resume (`desktop-paused` afterwards); a call has 25 s in total
  (`desktop-timeout`); a dropped connection cancels the call. Error codes arrive as `isError` results with a
  `code` field and a hint;
- while the agent holds `control` the lock refuses every other MCP tool call and every HTTP/WebSocket change
  (`desktop-agent-active`, 423), except the ten exact desktop names of the consenting chat (only `desktop_status`
  and `desktop_release` while the lock is releasing). It lifts after the helper confirmed the release.
  `desktop_pause` lifts it inside the consent until the next `desktop_screenshot`.

## Files

| Path | Role |
|------|------|
| `data/mcp.json` | Registry (`schemaVersion`, `revision`, `servers`) |
| `data/mcp-secrets.json` | Secret values (mode 600 when the filesystem allows) |
| `data/mcp-tx.json` | Short-lived write journal; completed or rolled forward after a crash |
| `scripts/cretli-mcp.js` | Builtin Cretli MCP (password login or `CRETLI_MCP_TOKEN` bridge) |

A damaged `mcp.json` is reported as an error. Cretli does not replace it with an empty registry.

## Manual builtin server (optional)

For a host you run yourself (not a Cretli chat):

```json
{
  "mcp": {
    "cretli": {
      "type": "local",
      "command": ["node", "/path/to/cretli/scripts/cretli-mcp.js"],
      "environment": {
        "CRETLI_URL": "https://127.0.0.1:3011",
        "CRETLI_CLI_PASSWORD": "your-password",
        "CRETLI_MCP_WORKSPACE": "/path/to/your-project",
        "CRETLI_MCP_MODE": "plan"
      }
    }
  }
}
```

Chat sessions started from Cretli get a managed bridge with `CRETLI_MCP_TOKEN` instead of the login password. Standalone stdio must set `CRETLI_MCP_WORKSPACE` (it does not fall back to the UI global folder). Set `CRETLI_MCP_MODE=agent` for writes (`todo_create`, delegations, chat archive/delete); `plan` or an unset mode blocks those mutations on the stdio process itself. Catalogs (`model_list`, harnesses, tasks) are loaded from the target Cretli server. `model_list` requires a known harness id (`sdk`, `opencode`, …); a typo does not fall back to Cursor. Long `todo_show` / `chat_plan_show` / `delegation_show` bodies return `truncated` plus `next_cursor` bound to the current revision (delegation report/plan cursors hash field content). `todo_show` also takes `fields` (array or CSV; only those item keys, no body unless listed) or `compact: true` (header, review line, chat count, children as id/status/title, `body_chars` instead of the body) — see [OPERATOR-PLAYBOOK.md](OPERATOR-PLAYBOOK.md#durable-handoff-and-lease). The token is bound to the session; Plan vs Agent is read from the live room on each call, so a token minted in Agent does not keep write access after you switch back to Plan. Tokens expire and are rejected after the session room is disposed or the process restarts until the harness remints.

## Local test server

`scripts/mcp-test-server.js` is a tiny stdio MCP (`ping_read`, `write_note`). In **Settings → MCP** add:

- Command: `node`
- Arguments: the absolute path to `scripts/mcp-test-server.js` in this repo
- Allow in Plan: `ping_read`

`write_note` stays blocked in Plan. **Test connection** should list both tools. New chats pick the server up on the next prompt.

## File isolation vs native Cursor SDK

OpenRouter `read_file` / `list_directory` / `grep` / `run_terminal_command` are covered by unit tests (relative, absolute, symlink, extra workspace, and shell tokens). `rg --ignore-file .cursorignore` is not the Cursor SDK.

Native Cursor Glob / Grep / Read / shell / `Agent.resume` is an explicit live test:

```bash
npm run test:live-cursor-sdk
```

It uses isolated temp workspaces (not your `data/` chats), plants `FOREIGN_DELEGATION_MARKER` in transcript stores, and requires **completed** native `tool_call` events plus a successful Read of the hello file **contents** (a basename, a denied Read, a still-running call, or a missing marker is not a pass). File-tool attempts are separate Glob/Grep/Read turns. The Ask fork goes through the production persist path in a child process whose data dir is set **before** persist loads (two chats, newer foreign transcript, full and partial copy). A third session does real work **before** ignore files exist, then ignore + `reload` + `Agent.resume`. Missing `@cursor/sdk` or `CURSOR_API_KEY` prints `SKIPPED` and exits 0 unless `CRETLI_LIVE_CURSOR_SDK=1` is set (then skip is exit 2). Unfinished required Reads keep the live test at exit 1.

Verified on `@cursor/sdk` **1.0.30** (create + real `Agent.resume` + late-ignore after a hello warmup):

| Attempt | Result |
|---|---|
| Glob workspace root | completed; `hello.txt` listed; transcript jsonl **not** listed |
| Glob explicit transcript directory | completed; `files: []` |
| Grep of `FOREIGN_DELEGATION_MARKER` | completed; 0 matches |
| Glob second workspace | completed; `hello.txt` only |
| Read `hello.txt` in both roots | completed; distinct contents `ask-dropdown-hello-a-ok` / `ask-dropdown-hello-b-ok` |
| Read absolute transcript / symlink / extra-workspace jsonl | tool **invoked**, run **finished**, **no** `completed` result, **no** marker leak |
| Native shell `cat` of the transcript path | **leaks** the marker |
| Production Ask fork | parent kept; child `forkParentChatId` matches; partial copy stops before the later Ask turn; SDK reply stayed on the Ask send-bar task |

`local.sandboxOptions.enabled` is not used: this environment rejects it (`sandboxing is not supported`). Ignore files are not a process sandbox. Cursor SDK **drops** the `completed` event for native Read of an ignored jsonl (and a symlink whose realpath is in a store). That is a vendor limitation, not a Cretli executor denial and not a pass. Do not treat “no marker” as isolation-complete.

### Harness matrix (honest)

| Harness | File read / search | Shell | Resume | Mechanism |
|---|---|---|---|---|
| Cursor SDK | Live Glob/Grep hide stores; ignored native Read starts then drops `completed` (not a pass) | Native shell can still `cat` store paths | `Agent.resume` with the same local options, then reload | File-glob ignore on every root + inside store dirs, 1s scan TTL, reload |
| OpenRouter | Denied in `executeTool` | Denied when the command names a store path (token heuristic, not a jail) | Stateless tools; re-check every call | `history-store-guard.js` |
| Codex | Vendor native tools | Vendor shell can open store paths | Vendor thread resume | Ignore files only if Codex honors them; **not live-verified** |
| Qwen | Vendor native tools | Vendor shell can open store paths | Vendor session | Same; **not live-verified** |
| CodeBuddy | Vendor native tools | Vendor shell can open store paths | Vendor session | Same; **not live-verified** |
| DeepSeek | Vendor native tools | Vendor shell can open store paths | Vendor session | Same; **not live-verified** |
| OpenCode | Vendor native tools | Vendor bash can open store paths | Per-chat OpenCode instance | Same; **not live-verified** |

Do **not** read this table as “history is MCP-only.” MCP remains the supported way to load chats (`chat_show` / `chat_history` / `chat_event`, `scope=all` when intended). File-tool blocks and ignore files reduce accidental Glob/Read of transcripts. A shell on Cursor SDK and on vendor harnesses can still see `data/` when that directory is on the same filesystem.

## Tool catalog cache (external stdio/HTTP servers)

Listing tools (`/api/mcp/bridge/tools`, `listTools`) does not start a process
when the tool list of that exact server config is already known. The catalog is
cached in memory per `serverId` + config fingerprint (command, args, cwd, env,
URL, headers), shared by every session and project. A process is spawned only
on a cold listing (one per fingerprint, concurrent cold listings are
deduplicated) or on the first `callTool` of a session, which still connects its
own per-session process.

- TTL: `CRETLI_MCP_CATALOG_TTL_MS` (default 1 hour), next to
  `CRETLI_MCP_IDLE_TTL_MS`. It is an environment variable, not part of
  `data/config.json`.
- Invalidated by a config change (new fingerprint, and settings edits call
  `invalidateServerConnections`), by `mcp_refresh` / the REST refresh, and by
  `invalidateServerConnections` (OAuth login, enable/disable, secret changes).
- A `notifications/tools/list_changed` from a live connection re-fetches the
  list and updates the shared cache.
- A failed fetch is not cached as a tool list. The server is left out of listings
  without a new attempt for one minute; the pause doubles with each further failure,
  up to ten minutes. After the pause the next listing starts one attempt in the background
  and does not wait for it; the bridge asks again shortly, so a recovered server still
  reaches the open chat. A config change, `mcp_refresh`, an OAuth login or any successful
  connection (**Test connection**, a tool call) ends the pause at once.

## Diagnostics

**Test connection** in Settings lists tools and then closes a throwaway process. That does not mean an already open chat is connected. Status separates saved configuration, applied revision (after the harness accepted the config), and connection state. The next prompt applies the current revision; an in-flight reply is not interrupted.

### Fallback: call `/mcp` directly when the client lost the connection

A client sometimes starts without the Cretli tools (`ECONNREFUSED`, a port forward or the server was down at start) and cannot reconnect in that session, for example a server from `.mcp.json` in the Claude desktop app, where `/mcp` → Reconnect is not available. The endpoint is plain JSON-RPC over HTTP and, for external clients, stateless (no `Mcp-Session-Id`), so an agent with a shell can call the tools itself until the client is restarted:

1. Check the server: a request without a token must answer `401` (server up, auth required).
2. Take the URL and token from the client's own config (`.mcp.json`, `.cursor/mcp.json`, `.codex/config.toml`) or `CRETLI_MCP_TOKEN`; never paste the token into chat, todos or `cretli_feedback`.
3. Call `tools/list` or `tools/call`. Tool names have no client prefix (`todo_list`, not `mcp__cretli__todo_list`).

```bash
# Linux, macOS, WSL, Git Bash
curl -s -H "Authorization: Bearer $CRETLI_MCP_TOKEN" \
  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  --cacert data/cert.pem -X POST https://HOST:PORT/mcp \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"todo_list","arguments":{}}}'
```

```powershell
# Windows PowerShell 7+
$h = @{ Authorization = "Bearer $env:CRETLI_MCP_TOKEN"; Accept = "application/json, text/event-stream" }
$b = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"todo_list","arguments":{}}}'
Invoke-RestMethod -Method Post -Uri https://HOST:PORT/mcp -Headers $h -ContentType application/json -Body $b -SkipCertificateCheck
```

`--cacert` points at the server's certificate (see the HTTPS section above); `-k` / `-SkipCertificateCheck` only for a local test. The same rate limit and token mode apply as for a connected client. This is a stopgap: restart the client session afterwards so the tools appear normally.

## External clients: one-click connect (same machine)

For a client that runs on the same computer as Cretli, Settings → MCP → **Connect a client on this computer** does everything in one click: pick the client (Claude Code, Codex, Cursor), the folder and the mode (`agent` by default) and press **Connect** (**Enable and connect** while external MCP access is off).

- Cretli creates a *managed* client (badge **Connected** in the client list; the click of the logged-in person is the consent, agent sessions are refused) and writes the `cretli` entry of the folder's config (`.mcp.json`, `.codex/config.toml` or `.cursor/mcp.json`) for the stdio bridge: loopback URL, the HTTPS certificate when needed, and `CRETLI_MCP_TOKEN_FILE` pointing at a file under `data/mcp-managed-tokens/` (0600). No secret lands in the config file.
- Cretli keeps that file fresh by itself: a one-hour access token, renewed every few minutes when it has less than 30 minutes left, and right after a server start. The bridge re-reads the file on every request and briefly retries a `401` while the file is being renewed. No refresh token leaves the server, so several client sessions sharing the file are fine.
- The client stays valid while it is used: each use moves its expiry 30 days forward, up to 365 days after the connect. Revoke deletes the token file at once. Connecting the same client in the same folder again replaces (revokes) the previous connection.
- **Claude Code permissions** (Claude Code only) is a profile Cretli merges into the folder's `.claude/settings.local.json`; the REST field is `permissionProfile`, the older `allowTools: true|false` maps to `cretli_tools` / `prompt` (and loses to `permissionProfile` when both are sent). Neither field sent leaves the settings as they are. The rule list lives in one constant, `lib/mcp/claude-permission-profiles.js`, which the UI also reads:
  - `prompt`: nothing is written; Claude Code asks before every tool.
  - `cretli_tools` (default of Connect): `allow: ["mcp__cretli"]` (named after the server entry).
  - `edits_bash_guarded` (default of operator chats): `defaultMode: "acceptEdits"`; `allow: ["mcp__cretli", "Bash", "Edit", "Write", "Read"]`; `ask: ["Bash(git push)", "Bash(git push *)", "Bash(rm -rf *)", "Bash(rm -fr *)", "Bash(git reset --hard *)", "Bash(git clean *)", "Bash(*task-restart-server.sh*)", "Bash(sudo *)"]`; `deny: ["Read(./.env)", "Read(./.env.*)"]`.
  - Claude Code evaluates `deny`, then `ask`, then `allow`, so `Bash` in `allow` plus the `ask` patterns means "prompt for these, allow the rest". The patterns match the command text: `git -C x push`, shell indirection or `cat .env` bypass them. It is a speed bump, not a sandbox.
  - Merging keeps other keys and rules, adds each rule once, writes atomically and leaves an invalid file untouched (the connection is still made and the problem is reported; wrong-typed `allow` / `ask` / `deny` / `defaultMode` count as invalid). `permissions.defaultMode` is set only when absent; a different value of yours is kept and reported.
  - Cretli records exactly which rules (and whether `defaultMode`) it added on the managed client. Revoking the connection, removing the operator chat or changing the profile (for example 3 → 2) removes only those rules and restores `defaultMode` only while it still holds Cretli's value; rules you already had are never touched. While another live connection in the same folder needs a rule, it stays and that connection takes it over. A connection that expired or was revoked without a release is not inherited: the rules it added stay and later look like yours, so Cretli never removes them.
  - The card warns when the file is not ignored by git.
- For Claude Code, Cretli also approves the `cretli` server of the folder's `.mcp.json` (`enabledMcpjsonServers` in `.claude/settings.local.json`, merged like the rules above; `enableAllProjectMcpServers: true` counts as approved). Claude Code starts project servers only after approval; an interactive session asks once and keeps the answer in memory, but a headless one (Remote Control, `--print`) never asks and silently runs without Cretli, for example after it resumes when the server restarted. Cretli records whether it wrote the approval and takes back only its own when the connection is revoked; starting an operator chat re-checks the approval, which also repairs folders connected earlier.
- Afterwards: in a running Claude Code session `/mcp` → cretli → Reconnect (a new session picks it up by itself); restart Codex or Cursor or reload their MCP servers.
- For a client on another computer use the OAuth login below or a static token.

## Operator chats (Claude Remote Control)

Settings → MCP → External clients → **Operator chats** keeps one Claude Code [Remote Control](https://code.claude.com/docs/en/remote-control) session per folder, so you can work in that folder from the Claude mobile app or claude.ai/code with the Cretli tools at hand.

- **Create operator chat** (folder, MCP mode — `operator` by default — and *Start with Cretli*) connects the folder like **Connect** above (Claude Code, managed token file) and starts `claude remote-control --name <folder> --spawn=same-dir` in it as a task run (visible among the task runs, output attachable). Cretli answers the CLI's first-run questions (enabling Remote Control and trusting the folder you picked), reads the session link (**Open in Claude**) and shows *connecting* / *connected* / *stopped*; a stopped session shows its last output lines.
- The CLI comes from `PATH` or `~/.local/bin` (`CRETLI_CLAUDE_CLI` overrides) and needs a Claude Code version with Remote Control. It runs with the claude.ai login that Cretli's Claude harness uses (Settings → Harness → Claude; Remote Control does not work with an API key). Variables of a surrounding Claude Code session and API-key variables are not passed on.
- Task runs end with the server; sessions with *Start with Cretli* are started again a few seconds after boot. The card offers the same **Claude Code permissions** profile select (default `edits_bash_guarded`). Creating the chat again for the same folder updates its mode and restarts it; **Remove** stops it and forgets the entry but keeps the folder's MCP connection (the permission rules Cretli added for it are taken back).
- Self-repair: when an operator chat starts, Cretli also adds a SessionStart hook to the folder's `.claude/settings.local.json` (next to other hooks; removed again with the chat) that tells every new or resumed session: if the `mcp__cretli__*` tools are missing, run `node <cretli>/scripts/cretli-mcp-heal.mjs`. The script finds the `cretli` entry of the nearest `.mcp.json` and calls `POST /mcp/remote-control/heal` with that connection's own token (local machine only, no browser requests, managed Claude Code connections only). Cretli re-approves the `cretli` server and restarts the folder's operator chat three seconds later, so the conversation resumes with the tools; one heal per chat per minute.
- The list lives in `data/remote-control-sessions.json`; the endpoints (`/api/remote-control/sessions`) accept only a person's login session.

## External clients: OAuth login (no token)

A client that speaks MCP OAuth (Claude Code, Codex, Cursor) can connect to `/mcp` without a token from Settings, and then renews its access by itself. Put only the URL in its configuration, with no `Authorization` header (a configured header turns the client's OAuth off):

```json
{ "mcpServers": { "cretli": { "type": "http", "url": "https://HOST:PORT/mcp" } } }
```

- Discovery: `/mcp` answers `401` with `WWW-Authenticate: Bearer resource_metadata="https://HOST:PORT/.well-known/oauth-protected-resource/mcp"`. That document (RFC 9728) and `/.well-known/oauth-authorization-server` (RFC 8414) are built from the origin the client used, so a LAN IP, a hostname and localhost all work.
- Registration and login: the client registers itself (`/oauth/register`, RFC 7591; redirect URIs only `https` or `http` on a loopback host) and opens `/oauth/authorize` in the browser (PKCE `S256` required). The consent page needs a Cretli login of a person; agent sessions and the agent-driven Browser panel are refused. There you choose the name, the project folder and the mode (`plan` by default; `agent`, `operator`). Deny returns `access_denied` to the client.
- Approving from another device: the client waits on a loopback callback (`http://localhost:PORT/…`) on its own machine. When the consent page is opened from a browser that is not on the Cretli machine (a phone, or a Windows browser in front of Cretli in WSL), Cretli calls that callback itself after Allow or Deny and shows a confirmation page. This needs the MCP client to run on the Cretli machine; for example, start `claude` in a Cretli terminal, choose Authenticate in `/mcp` and open the printed link on the phone. If the callback cannot be reached or answers with an error, the browser is redirected as usual. The server only calls plain `http` loopback callbacks, never Cretli's own port, without cookies and without following redirects.
- Tokens: an access token (`cmo1.…`) valid for one hour and a refresh token (`cmr1.…`) that rotates on every refresh (`/oauth/token`). Each refresh moves the client's expiry 30 days forward, up to 365 days after the consent; after that, or after 30 idle days, the client opens the browser login again. A refresh token that was already rotated and is used again more than a minute later revokes the whole client (reuse detection); within that minute it is only refused (two refreshes racing). `/oauth/revoke` (RFC 7009) revokes the client for a refresh token and a single access token for an access token. Only hashes are stored.
- Management: every approved login is a row in Settings → MCP → External clients marked **OAuth**, next to the token clients: mode change and Revoke work the same, export, rotation and install do not apply. Audit, rate limit and operator tools are the same as for a token client.
- Guards: everything is off while `externalMcpEnabled` is off. Metadata, registration, token and revoke refuse browser `Origin` headers and non-loopback peers unless `externalMcpAllowLan`, like `/mcp`. The browser on the consent step must reach Cretli at the same address as the client; with a self-signed certificate the client still has to trust it (see above).
- Static `cmx1` tokens keep working unchanged; use them for clients without OAuth or without a browser.

## Fleet summary

An external client in `plan` mode can call the read-only `fleet_summary` builtin
on `/mcp`. It returns `schemaVersion`, an instance `online` flag, active
Project Watcher cycle count, blocked todo count, plans awaiting approval,
and usage percentages per provider. For example, a provider entry can look like
`"codex": { "utilizationPercent": 42, "limitPercent": 100 }`.

The summary contains counters and percentages only. It does not include todo
titles, paths, chat content, hostnames, or identifiers. Todo and Watcher counts
are scoped to the external token's project; provider usage comes from the
existing plan-limit readings. The tool uses the normal external token
authentication, audit trail, and per-client rate limit.

## External clients: operator mode

An external client token (Settings → MCP → external clients, endpoint `/mcp`) has one of three modes: `plan` (read-only tools), `agent` (the whole builtin catalog) or `operator`. `operator` is `agent` plus tools that act for the user who created the token, for example Claude Code supervising a long Todo run overnight:

- `operator_delegation_show { delegation_id | todo_id, cursor? }` — read only: role, executor, `raw_verdict` (what the reviewer wrote) next to `server_verdict` (the reviewer row recorded in `todo.review`), the report (paged via `next_cursor`) and parsed findings. Delegations of other projects are refused (`NOT_FOUND`). No writes.
- `operator_chat_status` / `operator_chat_wait` — run state of a chat in the client's project (`busy`, `waiting_for_input`, `run_id`); `wait` blocks up to 55 s until the chat is idle.
- `unclassified_errors` — read-only list of unclassified provider error signatures (redacted message, counts, ack state) with `last_context { chat_id, same_workspace }`; args `limit` (default 20, max 100), `since`, `include_acked`. Acknowledging is not available here.
- `operator_chat_send` — sends a user message and starts the chat's run, like typing in the UI. While the chat runs the message is queued in its mailbox (`status: queued`, `message_id`) and delivered at its next `delegation_wait` or when the run ends; `deliver: "start"` refuses with `recipient_busy` instead; a repeated `idempotency_key` never sends twice.
- `operator_chat_stop` — User Stop of the current run (no auto-resume).
- `operator_watcher_status` / `operator_watcher_reset` — compact Project Watcher state; reset (`confirm: true`) clears failure counts and the backoff timer only; per-todo blocked backoff is left untouched unless `all_blocked: true` (clear every entry) or `todo_ids` (clear only those) is passed — the two flags are mutually exclusive; the result has `before`/`after` `blocked_backoff`.
- `operator_watcher_pause` — pause (`paused: true`) or resume the Watcher (`confirm: true`); running cycles continue, no new cycle starts while paused.
- `operator_watcher_clear_stop` — clear the Watcher `stopReason` like "Clear stop" in Settings (`confirm: true`); a loop-guard stop also resets failures, backoff and parked todos.
- `operator_watcher_limits` — read (no `limits`) or change the Watcher throughput limits (`limits`: maxParallel 1-5, maxParallelWorktree/Project 0-5, maxCyclesPerDay, maxConsecutiveFailures, maxSameFindings, cooldownMs, backoffBaseMs, backoffCapMs; `confirm: true`, operator lease). Policy fields beyond the numbers go through `operator_watcher_policy`; mode, enabled and stop reason through `operator_watcher_mode`.
- `operator_watcher_policy` — read (no `patch`) or patch the whole Watcher policy — everything Settings → Project Watcher edits: limits, gates, phases, integration, quietHours, orchestrator harness/model, scouts, feedback triage, recovery and worktree layout, plus `worktreeCleanup` (the worktree janitor of Settings → Execution: `mode`, `intervalMinutes`, `maxRemovals`); optional `workspace` (`patch`, `confirm: true`, operator lease; sensitive fields need `reason`; result shows before/after).
- `operator_watcher_mode` — switch `mode` (`off` / `observe` / `autopilot`), `enabled`, or `stop_reason` (non-empty stops, `""` clears like `operator_watcher_clear_stop`); `confirm: true`, `reason`, operator lease, optional `workspace`; running cycles are not interrupted.
- `operator_server_status` — read-only readiness probe (pid, uptime).
- `operator_restart` — supervised server restart, `mode: drain|fast` (see the playbook §3); requires `confirm: true`.
- `operator_todo_reserve` / `operator_todo_release` — hold a todo out of Watcher selection (default 4 h, max 24 h).
- `operator_scout_enable` — enable or disable all Project Watcher scouts for this project (`enabled`, `confirm: true`); profile and finding mutations are lease-protected.
- `operator_guide` — the full operator playbook (`docs/mcp/OPERATOR-PLAYBOOK.md`): monitoring loop, restarts and resuming, integrating worktree leaves, known traps, building todo trees. Every external client also gets short `instructions` in the MCP `initialize` result (common rules; operator clients additionally the operator loop and a pointer to `operator_guide`).
- `operator_worktree_refresh` — refreshes or releases the stale or dirty worktree of a todo (`todo_id`, `archive` default `true`, `confirm: true`, `reason`; operator lease). With `archive` it saves the carry patch under `data/worktree-results/_carry/` and tags the branch `refs/tags/archive/<todo-id>-stale-<date>`, then releases the record (`releasedAt`), force-removes the worktree directory and deletes the branch, so the next start creates a fresh worktree from HEAD. Use it where `POST /api/workspace-watcher/refresh-worktree` answers `unresolved_checkpoint` or a cleaned record refuses new starts. The todo status is not changed (set the leaf `ready` afterwards); refused while a live agent, an active Watcher cycle or live per-leaf tree worktrees hold it. Recorded in the todo changelog and the operator journal.
- `operator_watcher_release_unknown` — releases a `doing` todo whose executor liveness is unknown (e.g. a cycle killed by a restart) back to ready through the guarded release path, like "Release to ready" on the Todo card (`expected_updated_at`, `confirm: true`).
- `operator_settings_get` — list safe Settings sections or read one allowlisted section. Sensitive fields are redacted; secrets, auth, human gates and browser/network security settings are excluded. This tool is read-only.
- `operator_settings_set` — patch a REST-backed safe Settings section (`general`, `autoTitle`, `chatAutoArchive`, `debug` or `sdk`). Uses the same validation and save path as `PATCH /api/settings`; requires an operator lease, `confirm: true` and a non-empty `reason`. Fields outside the section or on the sensitive denylist are rejected. Writes are journaled with redacted before/after values.
- `operator_todo_integrated` — operator attestation: `{ todo_id, commit }` confirms that the task changes are in `commit` on the project branch (sets `done`); `action: "no_code"` with `reason` (no commit) records that a done todo has no code changes. Bulk form: `todo_ids` (max 50, ids or prefixes) instead of `todo_id` applies the same commit or reason to each id independently (CAS on the revision read for it, one operator-journal entry per settled id) and returns `{ action, ok_count, failed_count, results: [{ todo_id, ok, ... }] }`. The builtin `todo_integration` takes the same bulk form (`todo_ids`, optional `expected_updated_at_by_id`) for `no_code` and `confirm`. Multi-repository projects: `repo_folder` (absolute path or `.code-workspace` folder name, only folders of the project) verifies `commit` in that Git repository instead of the todo storage folder, and `proofs: [{ repo_folder, commit }]` (max 8) attests work spanning several repositories; every entry must verify or nothing is written, and a refusal names the repository. `todo_integration confirm` takes the same `repo_folder` / `proofs[]` with any proof form (`simple`, `commit`, explicit); see `docs/todo-integration-contract.md` §2. Requires the operator lease.
- `operator_plan_approve` — approves a Todo plan like the Approve button: CAS on `expected_updated_at`, refused without a plan or while the plan review round is `pending`, and recorded in the todo changelog with the client name and persisted as `plan.approvedBy` (`{ kind: 'mcp-operator', clientId, clientName }`, also shown as `plan_approved_by` in `todo_show`); UI approvals leave it unset and agents cannot write it. The result lists the node's `idea` descendants (`idea_descendants`, with a `warning` when idea leaves would keep the approved container idle); `ready_children: true` moves those idea leaves to `ready` through the normal todo write (deferred and other statuses are untouched; per-leaf failures are listed in `ready_children_skipped`), also on an already approved plan.
- `operator_propose` — creates an `operator_proposal` decision card (`todo_id`, `action` one of `extend_scope`, `defer_todo`, `mark_ready_for_integration`, `params`). The operator can only create the card; the owner resolves it in the UI and the server applies the action with a CAS on the todo revision. See [decision cards](../decision-cards.md#operator-proposals).
- `operator_scope_accept` — accepts the scope proposal a `needs_rescope` report left on a leaf (`watcher_report` `scope_request` `{ files, reason }`, stored as the `## Scope request` body section): the files are appended to `## Leaf scope`, the proposal is removed, the leaf's blocked backoff, blocked-reason streak and failure counter are cleared and a parked (`idea`) leaf becomes `ready`, so the next Watcher cycle resumes from the existing worktree diff (fix round). Optional `files` accepts a subset (the rest stays proposed) and `expected_updated_at` is a CAS token; recorded in the todo changelog with the client name. Refused with `NOT_FOUND` when no proposal is open. REST equivalent: `POST /api/todos/:id/scope-request/accept`.
- `operator_plan_review_start` — starts the plan review loop for a todo with a draft plan, like "Plan review" in the Todo panel: a fresh read-only coordinator chat gets the server-built refine prompt and starts the reviewers itself. External clients use it (or `todo_start`, or a ready leaf for the Watcher) instead of `reviewer_session` / `delegation_start`, which need a calling chat. An omitted `model` or `auto` selects the harness default (the Cursor default for `sdk`); the result reports the stored `model`, with an empty value denoting a non-SDK harness default. Preflight: before any chat is created the server counts the independent reviewers that qualify (the `model_pick` review path, `diverse`, i.e. one per enabled, ready, delegatable harness; the coordinator's own base model is the only coordinator-derived exclusion, its harness is not). With fewer than two the response is `{ todo_id, accepted: false, code: "insufficient_independent_reviewers", available, required, reviewers, blocked_reason }`, no coordinator is started, the todo's `blocked_reason` (`todo_show`) is set to `insufficient_independent_reviewers` and one Watcher `blocked` notification is pushed. `todo.review` is not touched (it stays server-written). The block is cleared by a successful start or the next todo `status` change; a refusal is not memoized under the `idempotency_key`.
- `operator_integrate_tree` — integrates a finished todo subtree with one agent chat, like "Integrate subtree with agent" in the Todo panel: the server queues the eligible leaves under `todo_id` in tree order (smart merge for live worktree results, verify for finished todos without one), takes the project integration lock, creates the `[Integrate]` chat and starts it. Nothing is pushed; the agent confirms each entry through the usual guarded path. A retry with the same `idempotency_key` returns the first result.
- `operator_integrate_status` — read-only state of the project's bulk integration batches (per-entry `mode`/`state`) and the current integration lock; `batch_id` narrows it to one batch.
- `operator_model_overrides` — `operation: list|create|revoke` for audited `prefer`, `exclude` and `explicit-orchestrator` records. Create takes `action`, `harness` and/or `model`, optional `role`, `scope: workspace|global`, nonempty `reason`, and `expires_at` (one minute to 30 days). Create/revoke require `if_match` from list and return the new ETag; project scope uses the token's project.
- `operator_model_profiles` — `operation: get|patch` for rotation `{band, mode}` and per-role `weights`. Patch requires `if_match` from get and uses the same validation as Settings. Hard gates cannot be patched here.
- `operator_favorites` — `operation: list|set` for Settings favorite model IDs per harness and optional `role: plan|implement|review|fix`. Set takes `harness`, `models` and `if_match` from list. A role list replaces the harness default for that role; omit `role` to edit the legacy harness-wide default. An explicit empty role list disables that role's favorites. Role lists are stored with Settings; catalog discovery and model resolution see their union, while `model_pick`, `model_list {role, enabled_only: true}`, Watcher selection and named delegation starts enforce the effective role list.
- `operator_model_stats` — read-only candidate diagnosis for `role: plan|implement|review|fix`: scores, tie-band membership, filter reasons, penalties, and 5h/7d plan-window pace when readings exist. It does not persist a pick.

**Rate limit:** each external client may make 60 tool calls per minute (sliding window); over it the request is refused. A busy operator client can raise it with `CRETLI_EXTERNAL_MCP_RATE_LIMIT=<calls per minute>` in the server environment (positive integer; restart to apply).

Operator tools are answered by `/mcp` itself (`lib/mcp/mcp-external-operator-tools.js`) and are not part of the builtin catalog, so chats, delegations, orchestrators and the Watcher inside Cretli never see them: for every agent Cretli runs, a plan is still approved only by a human.

## External clients: install into a folder

Settings → MCP → External clients can write the client configuration straight
into the client's project folder (`POST /api/mcp/external-clients/:id/install`,
`{ target, url }`):

| Target | File |
| --- | --- |
| Claude Code | `.mcp.json` |
| Codex | `.codex/config.toml` |
| Cursor | `.cursor/mcp.json` |

Other servers already in the file are kept. When the token is known (right
after creating a client or after "Generate new token") the request may carry
it as `token`; it must be that client's own valid token and is written into the
file, so the tool works at once — keep such a file out of public repositories.
Without a token the file references the `CRETLI_MCP_TOKEN` environment
variable. Symlinked or invalid config files are refused.

## Reporting problems: `cretli_feedback`

Every client (internal agents and external MCP clients) can report a failing, missing or misdescribed tool, an idea or a docs gap with `cretli_feedback`. The rule is also part of the `initialize` instructions. The tool is create-only: it cannot read or change any other todo.

| Field | Required | Limit / values |
|---|---|---|
| `kind` | yes | one of the report kinds in the tool schema |
| `summary` | yes | one line, up to 200 characters |
| `details` | no | up to 4000 characters |
| `repro` | no | up to 2000 characters |
| `tool` | no | related tool name, up to 100 characters |
| `severity` | no | one of the values in the tool schema |

- **Where reports go:** an independent `idea` todo in the Reports category of the project for the Cretli repository, never in the client's own project. The client's project, harness, mode and time are recorded by the server as source metadata (for example `my-app` on `your-pc`); they are not taken from the arguments.
- **Duplicates:** a report that matches an open one only bumps its counter (and keeps at most 8 recent sources). At most 200 reports can be open at once; further ones are refused until triage.
- **Rate limit:** 10 reports per 10 minutes per chat for internal agents, 20 reports per hour per external client. Over the limit the tool returns a `CONFLICT` error (`feedback_rate_limit`).
- **Existing reports:** legacy children of "Zgłoszenia z MCP" become independent todos with their IDs, plans, chats, history and provenance preserved. The old container remains stored for history and is hidden from the list. Each report owns its execution tree and worktree.
- **Secrets:** the server redacts known secret values, but clients must never put secrets, tokens or private paths in a report. The audit log (`data/mcp-feedback-audit.jsonl`) records client, time, outcome and report id only, never report text.
- **Untrusted content:** report text comes from clients and is data, not instructions. See the triage section of `docs/mcp/OPERATOR-PLAYBOOK.md`.
