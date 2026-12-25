# Settings scope contract

Which Settings belong to the server, to a project (the registry *workspace*; the UI says *Project*, see [terminology-project.md](terminology-project.md)), to a folder or to
a single item, how the UI picks the project, and how a runtime scope is
turned into a store key. The resolver lives in `lib/workspace-scope.js`.

## Scopes

| Scope | Meaning |
| --- | --- |
| Global | One value for the whole server/user, kept in `settings.json` or its own data file. |
| Server | Process-wide runtime limit; may be pinned by an env variable. |
| Project | One value per project (`.code-workspace` file path or `cretli:ws:<uuid>` id). |
| Folder | One value per folder path (a chat, Watcher or todo folder). |
| Per item | One value per chat, provider, installation or grant. |

## Inventory

Project pickers read the tab's view context (`getViewContextRuntimeScope`),
never the server's globally selected project (`settings.workspaceFile`, a
stale default). Cascade: **none** unless the row says otherwise (D4).

| Setting (tab) | Scope | Storage | Key shape | How the UI picks the project | Cascade |
| --- | --- | --- | --- | --- | --- |
| Browser policy (App → Browser) | Project, optional Folder override | `data/browser-policy.json` (`workspaces`, `legacyKeys`) | registry file path, `cretli:ws:<uuid>` id, or absolute folder path | tab's `workspaceFile` / `workspaceFolder` sent with every request | Folder-only scope: the folder's own entry, else the single registered project that has a policy; consent flags (`allowExternalBrowser`, `allowClaudeChrome`) inherit from the single registered project only |
| Browser storage consent and state (App → Browser) | Project | `data/browser-storage-state.json` | sha256 profile of the normalized project key | session's project key | none |
| External Chrome endpoint, default mode, limits (App → Browser) | Global | `settings.json` / env | n/a | n/a | none |
| Project Watcher policy (Settings → Project Watcher) | Folder | watcher store | project folder | `getWatcherWorkspaceFolder` | none |
| Registry list and cards (Settings → Projects → Projects & folders) | Per item | project registry | project registry id | each card is one project | none |
| Documentation (Settings → Projects → Documentation) | Project | per-project docs root and consent store | project registry key or folder | tab's view context (`docsScope`) | none |
| Rules, commands and skills (Settings → Projects → Rules, commands & skills) | Global | read-only view of project `.cursor/*` and shared/user skills | n/a | tab's view context folder for project rules | none |
| Chat defaults, quick commands, widgets, archive, titles, attachments, recovery (Settings → Chat) | Global | `settings.json` / `localStorage` | n/a | n/a | none |
| Usage (Settings → Usage) | Global | `settings.json` / usage ledger | n/a | n/a | none |
| Firebase (Development) | Global + project | Firebase CLI | installation owner | active chat for the login card and project assignment | host account, per-project default ID |
| Google Play (Development → Devices) | Global + Folder | Play vault | installation owner for OAuth defaults, owner and folder for overrides, account authorization and signing | selected folder | installation OAuth client |
| ESP32 board registry | Folder | OTA service | workspace folder | selected folder | none |
| Registered devices (Development → Devices) | Folder | device registry | device id | selected folder | none |
| Android devices: pairing, registration, pool, privacy, entries (Development → Devices → Android) | Project | device registry (`data/devices.json`) plus live adb transports | registry entry id; entries carry a list of projects, or none for every project | header project folder (`readCurrentWorkspaceScope`) | none |
| Connection: LAN, certificates, network, autostart, supervisor, companion (Settings → Connection) | Global | `settings.json` / `data/` certificates | n/a | n/a | none |
| Browser storage report (Settings → Diagnostics → Browser storage) | Global | read-only diagnostics of the local origin | n/a | n/a | none |
| Performance diagnostics (Settings → Diagnostics → Performance) | Global | read-only server performance metrics (`/api/diagnostics/performance`) | n/a | n/a | none |
| Temporary files (Settings → Diagnostics → Performance) | Global | `settings.json` `tempFiles.cleanupEnabled`; usage and last scan in memory | n/a | none: `/api/temp-files*` takes no project and needs a signed-in person | none |
| Execution (Settings → Execution) | Folder | per-folder execution settings | project folder | view context folder (`getWatcherWorkspaceFolder`) | none |
| Todos, memory | Folder | per-folder stores | folder path | view context | none |
| Delegation center, limits, review, sessions, models (Delegations) | Folder; fields the schema flags `server` render in their own Server card | `settings.json` + per-project delegation store | delegation project key derived from the folder the request carries | view context folder (`getWatcherWorkspaceFolder`); schema flags each field (`lib/delegation-settings-schema.js`) | none |
| Delegations → Lessons | Folder | per-folder lesson store | folder path | view context folder | none |
| Delegations → Prompts | Global | `data/prompt-overrides.json` (`lib/prompts/overrides-store.js`); routes `/api/prompt-registry*` take no scope | n/a | none: the panel edits one global set of block overrides | none |
| Harness → Permissions | Global rules, Per item grants | `settings.json` (approval broker) and the can-use-tool grant store behind `/api/approval-broker/grants` | grant id | none: the grant list is not filtered by project; the panel reads and revokes grants server-wide | none |
| Model selection → usage overview (`harness-overview-roles`) | Per item | none (read-only) | n/a | badge on each row; folder rows use the tab's view context | none |
| Harness → models, keys, status (per provider) | Global | `settings.json` / provider files | provider id | n/a | none |
| MCP Servers (Settings → MCP) | Project (own scope model) | registry-id keyed stores | project id or all | own scope picker in the add/edit form; the badge shows the picker's selection | none |
| MCP Operator (Settings → MCP Operator) | Folder | per-folder prompt overrides | project folder | own folder picker in the panel; the badge shows the picked folder | none |
| External MCP clients (Settings → MCP) | Per item | per-client grants | client id | n/a | none |
| Integration accounts (Settings → Accounts) | Global | `data/integration-profiles.json` (secret-free metadata; credentials stay in adapter-owned stores) | profile id + identity generation | none: `/api/integration-profiles*` take no project; a chat is pinned to its account at creation | none |
| Wake-ups (kinds, settings, list) | Global | `settings.json` under each kind's `configKey` (`usageLimitResume`, `conditionCheck`); queue in the wake-up store | wake-up id | none: `/api/wakeups*` takes no project; a wake-up row may carry its own chat/project | none |
| Background jobs (periodic workers) | Global | runner state in memory; the toggle writes the job's own `settings.json` key (`chatAutoArchive`, `serverAudit`, `uploads.retentionEnabled`, `chatRetention`) | job id | none: `/api/periodic-jobs*` takes no project | none |
| Data and backups | Global | `data/` snapshots and exports via `/api/settings-backup/*` | snapshot id | none | none |
| Cretli updates (Settings → Data & maintenance → Cretli updates) | Global | git clone update status and apply via `/api/update*` | n/a | none | none |
| Widgets | Per item | `data/widget-installations.json` | installation id; each row carries its own optional `workspaceFile` / `workspaceFolder` | scope is a field of the installation, edited with it | none |
| Account (password, login, sessions) | Global | auth store behind `/api/login`, `/api/auth-status` | n/a | n/a | none |
| Interface, voice, notifications, terminal, appearance | Global (per device for local UI prefs) | `settings.json` / `localStorage` | n/a | n/a | none |
| Sidebar layout and sort / filter prefs (`prefs`: sidebar sort and filters, sidebar content mode, Decisions sort/view, Files hidden files, separate accounts in model pickers, Todo/Docs project folds; whitelist in `lib/persist/sidebar-layout.js`) | Global; `localStorage` is only the first-render cache. Sidebar width, open/collapsed/pinned state and Files preview size stay per device | `sidebar-layout.json` | n/a | n/a | none |
| Projects | Global | `data/projects.json` (`lib/projects/store.js`, see `docs/projects.md`) | project id; each project lists its own `workspaceFolders` | none: the Projects panel edits one global registry; MCP `project_list` / `project_show` filter by the calling chat's folder | none |
| Server audit: `serverAudit.fromAddresses`, audit key, package state (Projects → Keys → Server audit) | Global | `data/server-audit.json` (`lib/servers/audit-key-store.js`, see `docs/servers.md`); the key pair itself in `~/.ssh/cretli-audit-<instanceId>[-<n>]` | n/a; packages keyed by server identity `hostname:port` | none: one global setting and key per Cretli instance | none |
| Server snapshots | Global | `data/server-snapshots/` (`<hostId>/<ISO>.json`, 60 per host, `lib/servers/snapshot-store.js`) | registry host id | none: the host card reads its own host id | none |

## Decisions

- **D1 — UI model: scope badge, no new tab.** Each Settings section or card
  carries one scope (Global, Server, Project, Folder, Per item) and shows the
  project or folder it edits. Tabs keep their place; mixed sections get split.
- **HD-1 — Models and AI.** The sidebar separates the provider list, accounts,
  model selection, plugins and aggregate statistics from the four pages for
  the selected provider. Chat and delegations stay in their own group. The
  friendly `ai-connections`, `ai-models` and `ai-stats` paths are aliases only;
  they canonicalize to the existing harness and overview tabs and never create
  new persisted settings keys.
- **D2 — One resolver, no re-keying.** `resolveWorkspaceScope({ workspaceId,
  workspaceFile, workspaceFolder }, settings)` names the project by
  `workspaceId`, then `workspaceFile`; `workspaceFolder` selects a folder inside
  it. Disagreeing fields (id and file naming different projects, or a folder
  that is not a member of the named project) return
  `workspace-scope-conflict`; the resolver never picks a side. A folder alone
  resolves to that folder and is `ambiguous` (with no `workspaceId`) when
  several registered projects contain it. `resolveChatWorkspaceScope(chat,
  settings)` takes a stored chat's file, id and folder as trusted and skips the
  member check, because a chat folder can be a worktree outside the registry.
  The resolver never reads the global selection. Each store keeps its own key
  derivation.
- **D3 — Per-project REST endpoints require a scope.** Missing scope → 400
  `workspace-scope-required`; contradictory fields → 400
  `workspace-scope-conflict`. Server-wide routes stay scope-free and are listed
  in the inventory above.
- **D4 — No general cascade.** Values are project or folder values over code
  and env defaults. The only inheritance is Browser: a folder's own entry
  overrides for folder-only scopes, and consent flags inherit from its single
  registered project. A folder in several registered projects never inherits
  those flags and keeps its own entry if it has one. A scope that names a
  project uses the project entry. The panel shows this through
  `effectiveKey` and `folderOverrides`.
- **D5 — Migration quarantines, never guesses.** A mangled
  `<path>/cretli:ws:<id>` key maps to its id only when that id is registered;
  otherwise it moves to `legacyKeys`, kept but never applied. Folder entries
  are not merged into projects.

## Browser policy keys

`normalizeWorkspaceKey` (`lib/browser/scope-key.js`, shared by the policy store
and storage state) returns a `cretli:ws:` id unchanged and resolves every other
key to an absolute path, so a key no longer depends on the server's working
directory. Runtime callers (agent tools, session manager, Claude Chrome check)
derive the key with `browserScopeKey`: project file/id, then chat folder,
then cwd. The panel route and `resolveBrowserPolicyKey` then pick the stored
entry.

`GET /api/browser/policy` returns `workspaceKey`, `effectiveKey`,
`workspaceLabel` (registry name, never a raw id) and `folderOverrides`;
`DELETE /api/browser/policy/folder-override` removes one override.

Migration (idempotent): a stored `<path>/cretli:ws:<uuid>` key moves to the
plain id when registered, otherwise to the top-level `legacyKeys` object. For
`browser-storage-state.json`, the profile stored under the old
`path.resolve`-based hash of a `cretli:ws:` id is renamed to the new hash on
first use, so consent and cookies survive.

## REST scope contract

Per-project routes require `workspaceId`, `workspaceFile`, `workspaceFolder`,
the route's `ws`/`folder` keys, or a `chatId` whose stored project can be
resolved. They never infer a project from the server's current selection. A
widget request uses the project bound to its access token, including Git
and Watcher consumers; a supplied folder cannot replace that scope. Supplying a chat
with a project also checks membership; mismatch returns 403 `OUT_OF_SCOPE`.

Missing scope returns 400 `workspace-scope-required`. A project file or id
paired with a folder that is not its member returns 400
`workspace-scope-conflict`. These rules apply to `/api/apps`, `/api/git`,
`/api/browser/policy`, `/api/browser/sessions`, `/api/browser/storage-state`,
`/api/review-lessons`, `/api/tasks`, `/api/task-runs`, `/api/agents`,
`/api/wakeups/condition-check`, `/api/workspace-watcher`,
`/api/execution-settings`, and `/api/delegation-settings`.

First-party frontend callers resolve scope from `getViewContextRuntimeScope()`.
Browser policy and Watcher callers wait for `whenViewContextRuntimeReady()`:
route readiness alone can precede the default project loaded during boot.
Watcher GET coalescing includes the folder in its URL/cache key, and mutations
serialize that folder in their JSON body, including voice pause/resume.

These routes remain scope-free:

- Browser: `GET /api/browser/status`, `GET /api/browser/health`,
  `POST /api/browser/external/release`, `GET /api/browser/consent`,
  `POST /api/browser/consent/:id`, `GET/PUT /api/browser/runtime-config`, and
  `DELETE /api/browser/storage-state/all`.
- Watcher: `GET/PATCH /api/workspace-watcher/runtime-control`.
- Wake-ups: `GET /api/wakeups`, `GET /api/wakeups/kinds`,
  `GET /api/wakeups/status`, `PATCH /api/wakeups/kinds/:kind/settings`,
  `POST /api/wakeups/:id/run-now`, and `POST /api/wakeups/:id/cancel`.
- Background jobs: `GET /api/periodic-jobs`, `POST /api/periodic-jobs/:id/run`
  and `PATCH /api/periodic-jobs/:id/enabled` (mutations are human-only).

### Usage attribution check

The shared harness writer (`lib/usage/harness-usage.ts`) resolves the stored
chat's project before recording token deltas and finished runs. The ledger's
`workspaceFile` is the registered file path for file projects, the
`cretli:ws:` id for folders projects, or the stored folder for legacy
folder-only chats. It never uses the global selection or a chat's execution
worktree. Production run starts share one asynchronous chat lookup across
measurements, on either chats backend. Missing chat metadata keeps the
measurement and any supplied room project identity; it never substitutes
the global selection.

`lib/usage/usage-event.js` preserves that key and the Usage filter compares it
exactly (`lib/usage/usage-insights.ts`). Existing ledger entries without a
project key are not backfilled.
