# Project / Workspace Terminology Specification

> **Status:** Source of truth for Stages 2–4 of the terminology unification
> (`Semantyka: Projekt = workspace`).
> **Scope of Stage 1:** Inventory, target PL/EN glossary, and collision list.
> No runtime behaviour, API payloads, or `data/` files are changed by this document.

---

## 1. Core Rule

1. **User-facing UI (PL & EN) and MCP tool descriptions always say `Projekt` / `Project`.**
   A Cretli project is the single top-level unit shown in the sidebar, header switcher,
   TODOs, chats, settings, devices, docs, and the Projects panel.
2. **Internal identifiers stay `workspace*`.**
   On-disk storage (`data/workspaces.sqlite`, `data/projects.json`), registry IDs,
   API request/response field names (`workspaceId`, `workspaceFile`, `workspaceFolder`),
   i18n key paths (`workspace.*`, `sidebar.allWorkspaces`, etc.), CSS classes, and JS module
   names are **not** renamed. Where external APIs or MCP tools expose new `project*`
   names in Stages 2 and 4, they are added as **aliases** alongside the existing
   `workspace*` / `wsreg_*` names.
3. **The `Project` entity (environments, SSH hosts, triggers) is not a separate world.**
   Under the unified model (`meta.workspaceModel === "v2"`, already implemented in
   `lib/projects/workspace-model.js` and `lib/projects/migrate-workspace-model.js`),
   each project pairs 1:1 with a workspace registry row (`workspaceId`), so environments,
   hosts, and triggers are sections of that project rather than a parallel registry.

---

## 2. Target Glossary (PL / EN)

Use this table as the canonical reference for Stage 3 (UI copy) and Stage 4 (MCP & docs).

### 2.1 Primary Terms

| Concept | Polish (PL) | English (EN) | Internal / Keep As-Is |
| --- | --- | --- | --- |
| Top-level unit (workspace registry row) | **Projekt** | **Project** | `workspace`, `workspaceId` |
| Plural | **Projekty** | **Projects** | `workspaces` |
| Global scope filter (sidebar, search, servers) | **Wszystkie projekty** | **All projects** | `scopeAll`, `allWorkspaces` |
| Currently selected unit | **Aktywny projekt** | **Active project** | `activeWorkspace` |
| Sidebar filter toggle | **Tylko aktywny projekt** | **Active project only** | `filterActiveWorkspace` |
| Grouping toggle | **Grupuj według projektów** | **Group by project** | `groupByWorkspace` |
| Header / quick switcher action | **Przełącz projekt** | **Switch project** | `workspaceTitle`, `quickSwitchAria` |
| Cross-project TODO move | **Przenieś do projektu** | **Move to project** | `moveTodo`, `confirmMoveToWorkspace` |
| Project directory on disk | **Folder projektu** | **Project folder** | `workspaceFolder` |
| Primary folder (TODO home, `repo` role) | **Folder domyślny projektu** | **Default project folder** | `defaultFolder`, `todoHome` |
| Secondary helper folder (`context` role) | **Folder kontekstowy** | **Context folder** | `role: 'context'` |
| Git repository folder (`repo` role) | **Folder repozytorium** | **Repository folder** | `role: 'repo'` |
| Named part of a project (directory + capabilities + run profiles) | **Moduł** | **Module** | `moduleId`, `project.moduleManifest` |
| Project environments (local/staging/prod) | **Środowiska projektu** | **Project environments** | `project.environments[]` |
| Project SSH hosts / servers | **Hosty projektu** / **Serwery projektu** | **Project hosts** / **Project servers** | `environment.hosts[]` |
| Project-scoped settings | **Ustawienia projektu** | **Project settings** | `scope: 'workspace'` |
| Settings category group | **Projekty** (was *Workspace i projekty*) | **Projects** (was *Workspace & projects*) | `settings.categoryGroup.workspace` |
| Settings category | **Projekty i foldery** | **Projects & folders** | `settings.category.workspace` |
| Workspace Memory (UI label) | **Pamięć projektu** | **Project memory** | `wmem_*`, `workspace_memory_*` |
| Workspace Watcher (UI label) | **Watcher projektu** / **Strażnik projektu** | **Project Watcher** | `watcher_*`, `workspace_watcher_*` |
| Workspace Scout (UI label) | **Skaut projektu** | **Project Scout** | `scout_*` |
| Integration lock / boundary | **Blokada integracji projektu** | **Project integration lock** | `integration_locked` |
| Clone with alternate default folder | **Klon projektu** | **Project clone** | `#clone-`, `cloneTitle` |
| Cross-project badge | **Projekt: {workspace}** | **Project: {workspace}** | `chatWidgets.workspaceBadge` |

### 2.2 Terms That Stay Unchanged (Exceptions)

| Term / Pattern | Reason to Keep | Examples |
| --- | --- | --- |
| `.code-workspace` | VS Code / Cursor file format extension | `workspace.workspaceTitle`, `firstRun.workspaceHint`, `lib/messages.js:229,232,233,541,544,545` |
| `workspaceId`, `workspaceFile`, `workspaceFolder` | Internal API/storage contract & i18n interpolation placeholders (`{workspace}`) | `lib/mcp/builtin/*`, `app_front/core/api/*` |
| `execution_mode=project` | Existing enum value (`inherit \| worktree \| project`) in TODO schema & MCP | `lib/mcp/builtin/todo-tools.js:1262,1361,1363,1605` |
| `project` (verb) / `projected` (adjective) | Unrelated English meanings ("project fields", "projected exhaustion") | `lib/mcp/builtin/todo-tools.js:1012`, `app_front/i18n/en.js` `billing.exhaustsAt` |
| Claude Code `project` / `local` settings | External tool's own configuration layer names | `app_front/i18n/{pl,en}.js` `usage.claudeRetentionHint` |
| `~/projects`, `/home/you/project` | Example filesystem paths in input placeholders | `workspace.addFolderPlaceholder`, `projects.unified.addFolderPlaceholder` |

---

### 2.3 Stage 3 Wording Decisions (resolved alternatives)

Stage 3 applied the glossary to `app_front/i18n/{pl,en}.js`, `lib/messages.js` and the static
fallbacks in `public/index.html` (i18n keys, ids, API fields and CSS classes unchanged).
Where §2.1 listed two options, the UI uses exactly one:

| Concept | Decision (PL / EN) | Not used |
| --- | --- | --- |
| Workspace Watcher | **Watcher projektu** / **Project Watcher** | *Strażnik projektu*, *Strażnik workspace* |
| Workspace Scout | **Skaut projektu** / **Project Scout** | *Workspace Scout* |
| Project SSH hosts / servers | **Hosty projektu** / **Project hosts** | *Serwery projektu*, *Project servers* |
| Execution mode `project` | **Folder projektu (bez worktree)** / **Project folder (no worktree)** (enum value stays `project`) | *Katalog projektu* |
| `.code-workspace` file label | **Plik .code-workspace** / **.code-workspace file** | *Plik workspace* |
| Cretli install directory (backups) | **katalog instalacji Cretli** / **Cretli installation directory** | *katalog projektu Cretli* |
| Widget host page | **swojej stronie lub w aplikacji** / **your site or app** | *stronie projektu* |

The "Move to project" flow (todo start dialog with a target project) and the new-chat project
picker take their rows from the same list as the sidebar selector
(`isSidebarSelectableWorkspace`, `listNewChatWorkspaces`), so a project that is hidden from the
sidebar selector (missing file, no enabled folder, disabled in the sidebar config) is not offered
as a move target either.

### 2.4 Moduł / Module

- **Definition:** A **Moduł / Module** is a named part of a project with its own stable `moduleId`,
  pointing to a relative directory (`relativePath`) inside one of the project's repository folders
  (`repoFolder`), together with its capabilities (`capabilities`, e.g. `android`, `web`,
  `firmware`, `backend`, `dotnet`, `linux`, `library`, `other`) and run profiles (`runProfiles`).
- **Identity:** Module identity is defined by the pair `(workspaceId, moduleId)`.
  - Two projects/workspaces may reuse the same `moduleId` (for example `app`) without any
    settings, defaults, dismissed discovery candidates, or chat selections leaking between them.
  - Multiple modules may coexist inside one repository folder — including multiple applications of
    the same platform (e.g. two Android apps) or two distinct modules pointing to the same
    directory (e.g. `.`), differentiated by `moduleId`.
- **Not a project or environment:** A module does **not** create a new project (`workspaceId`) and
  does **not** represent a deployment environment (`local` / `staging` / `production` remain
  separate under `project.environments[]`).
- **Storage & selection:** Stored per project in the versioned `project.moduleManifest` (`version: 1`,
  `lib/projects/modules.js`). A project without `moduleManifest` continues to work unchanged.
  An explicit `chat.moduleId` takes precedence over `moduleManifest.defaultModuleId`; when a chat
  runs in a Git worktree (`chat.executionFolder`), `relativePath` resolves safely inside the
  worktree root, rejecting any traversal (`..`) or symlink escaping the repository root.

---

## 3. Usage Inventory

Counts were collected on commit `b4b9805cff66` across the repository (excluding `node_modules/`, `.git/`, `public/dist/`, and `data/`).
Token regexes: `\bworkspace\w*` (case-insensitive), `\bproject\w*` (case-insensitive), `\bprojekt\w*` (case-insensitive).

### 3.1 Summary by Area

| Area | Matched Files / Total | `workspace*` | `project*` | `projekt*` | Notes |
| --- | --- | ---: | ---: | ---: | --- |
| `app_front/i18n/pl.js` (raw tokens) | 1 / 1 | 359 | 23 | 99 | Includes key names + values |
| `app_front/i18n/en.js` (raw tokens) | 1 / 1 | 369 | 129 | 0 | Includes key names + values |
| `app_front/i18n/pl.js` (**values only**) | 365 / 10,058 keys | **310** | **5** | **99** | User-visible PL strings |
| `app_front/i18n/en.js` (**values only**) | 379 / 10,058 keys | **320** | **111** | **0** | User-visible EN strings |
| `lib/messages.js` | 1 / 1 | 69 | 3 | 1 | Server-side EN + PL messages (44 matching lines) |
| `lib/mcp/builtin/*` | 39 / 50 | 936 | 107 | 0 | Includes 94 `description:` lines across 23 files |
| `docs/**/*.md` | 194 / 278 | 2,442 | 382 | 40 | Highest density in watcher/architecture/projects docs |
| `README.md` & `.cursor/rules/*.mdc` | 3 / 5 | 5 | 3 | 0 | `README.md` (3/1), `cretli-system.mdc` (2/0), `cretli-comments-english.mdc` (0/2) |
| `public/index.html` | 1 / 1 | 144 | 14 | 0 | Mostly `data-i18n`, IDs, CSS classes, fallback text |
| `app_front/` (excl. `i18n/`) | 394 / 1,122 | 5,843 | 449 | 1 | Mostly internal JS identifiers; see breakdown below |

### 3.2 `app_front/i18n/{pl,en}.js` — Breakdown by Top-Level Section (Values Only)

Both files contain 10,058 leaf keys (213 key paths contain `workspace`, 222 contain `project`).

| Section | PL matched keys | PL `workspace*` | PL `project*` | PL `projekt*` | EN matched keys | EN `workspace*` | EN `project*` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `settings` | 98 | 93 | 1 | 14 | 100 | 96 | 15 |
| `todo` | 43 | 45 | 0 | 1 | 43 | 45 | 1 |
| `projects` | 34 | 8 | 0 | 37 | 35 | 8 | 38 |
| `chat` | 33 | 28 | 0 | 11 | 33 | 29 | 10 |
| `workspace` | 31 | 33 | 1 | 0 | 31 | 34 | 1 |
| `sidebar` | 17 | 19 | 0 | 0 | 17 | 19 | 0 |
| `chatWidgets` | 13 | 13 | 0 | 5 | 13 | 13 | 4 |
| `androidLab` | 8 | 3 | 0 | 6 | 13 | 3 | 12 |
| `widget` | 9 | 9 | 0 | 2 | 9 | 9 | 2 |
| `quickReplies` | 7 | 9 | 0 | 0 | 7 | 9 | 0 |
| `car` | 8 | 8 | 0 | 0 | 8 | 8 | 0 |
| `esp32Ota` | 6 | 0 | 0 | 6 | 6 | 4 | 2 |
| `apps` | 5 | 5 | 0 | 1 | 7 | 5 | 3 |
| `worktrees` | 3 | 2 | 0 | 1 | 6 | 2 | 4 |
| `android` | 3 | 2 | 0 | 3 | 3 | 2 | 3 |
| `browser` | 5 | 5 | 0 | 0 | 5 | 5 | 0 |
| `servers` | 4 | 0 | 0 | 4 | 4 | 0 | 4 |
| `firstRun` | 3 | 2 | 2 | 0 | 3 | 2 | 2 |
| `sendBar` | 4 | 0 | 0 | 4 | 4 | 0 | 4 |
| `voice` | 4 | 2 | 0 | 2 | 4 | 2 | 2 |
| `git` | 3 | 2 | 0 | 1 | 3 | 2 | 1 |
| `widgetPanel` | 3 | 3 | 0 | 0 | 3 | 3 | 0 |
| `usage` | 3 | 2 | 1 | 0 | 3 | 2 | 1 |
| `docs` | 2 | 2 | 0 | 0 | 2 | 2 | 0 |
| `decisions` | 2 | 2 | 0 | 0 | 2 | 2 | 0 |
| `header` | 2 | 2 | 0 | 0 | 2 | 2 | 0 |
| `files` | 2 | 2 | 0 | 0 | 2 | 2 | 0 |
| `sdkView` | 2 | 2 | 0 | 0 | 2 | 2 | 0 |
| `backgroundJobs` | 2 | 2 | 0 | 0 | 2 | 2 | 0 |
| `tasks` | 1 | 1 | 0 | 0 | 1 | 2 | 0 |
| `plans` | 1 | 1 | 0 | 0 | 1 | 1 | 0 |
| `terminal` | 1 | 1 | 0 | 0 | 1 | 1 | 0 |
| `agents` | 1 | 0 | 0 | 1 | 1 | 0 | 1 |
| `navigation` | 1 | 1 | 0 | 0 | 1 | 1 | 0 |
| `harnessVersion` | 1 | 1 | 0 | 0 | 1 | 1 | 0 |
| `billing` | 0 | 0 | 0 | 0 | 1 | 0 | 1 *(false positive: "Projected")* |
| **Total** | **365** | **310** | **5** | **99** | **379** | **320** | **111** |

### 3.3 `app_front/` Components & Feature Areas (Excl. `i18n/`)

| Feature Area | Matched Files / Total | `workspace*` | `project*` | `projekt*` | Key UI Entry Points |
| --- | --- | ---: | ---: | ---: | --- |
| `app_front/app/appShell` | 28 / 45 | 1,078 | 20 | 0 | `workspaceContext.js`, `workspaceSettings.js`, `workspacePopoverMenu.js` |
| `app_front/features/chat` | 81 / 264 | 1,178 | 30 | 0 | `newChatModal.js`, `chatCreateFromModal.js`, `voiceWorkspaces.js`, `todoWidgetModel.js` |
| `app_front/features/sidebar` | 48 / 85 | 966 | 3 | 0 | `sidebarRender.js`, `sidebarSearchService.js`, `sidebarOnlyActiveFilter.js` |
| `app_front/features/todo` | 32 / 57 | 495 | 4 | 0 | `todoAgentStart.js`, `todoWorkspaceScope.js`, `todoWorkspaceGroups.js` |
| `app_front/features/settings` | 42 / 113 | 423 | 18 | 1 | `settingsCategories.js`, workspace/watcher/execution tabs |
| `app_front/features/projects` | 9 / 9 | 66 | 242 | 0 | `projectsPanel.js`, `workspaceSettingsNotice.js`, `projectWorkspace.js` |
| `app_front/features/devices` | 19 / 37 | 180 | 47 | 0 | Android Lab / ESP32 OTA / device registration views |
| `app_front/features/docs` | 5 / 16 | 44 | 0 | 0 | Docs root & notes sidebar |
| `app_front/features/widgets` | 1 / 2 | 59 | 0 | 0 | `widgetPanel.js` |
| `app_front/components` | 7 / 40 | 15 | 5 | 0 | Shared UI/chat/todo Lit components |
| `app_front/core` | 12 / 45 | 342 | 3 | 0 | `core/api/todos.js` (internal API client — keep `workspace*`) |
| `app_front/css` | 13 / 41 | 146 | 3 | 0 | `_global.scss`, `_sidebar.scss` (CSS classes — keep `workspace*`) |

### 3.4 `lib/messages.js`

44 matching lines across EN (`L16–L284`) and PL (`L328–L596`), 22 symmetric message pairs:
- External MCP consent (`L16, L20–21` / `L328, L332–333`)
- Watcher & integration locks (`L56, L64, L280, L284` / `L368, L376, L592, L596`)
- Files/Git/Worktree errors (`L112–113, L123, L130–131, L136, L163–164, L170` / `L424–425, L435, L442–443, L448, L475–476, L482`)
- Tasks & Workspace registry errors (`L178–179, L193, L229–233` / `L490–491, L505, L541–545`)

### 3.5 `lib/mcp/builtin/*`

39 of 50 files reference `workspace*` (936 tokens) or `project*` (107 tokens).
Files with user/agent-visible tool names or `description:` strings mentioning `workspace`/`project`:

| File | `ws` | `proj` | `description:` lines | Exposed Tool Names with `ws`/`project` |
| --- | ---: | ---: | ---: | --- |
| `lib/mcp/builtin/todo-tools.js` | 162 | 23 | 18 | *(none — uses `todo_*`, param `target_workspace_folder`, enum `execution_mode=project`)* |
| `lib/mcp/builtin/chat-tools.js` | 41 | 0 | 13 | *(none — uses `chat_*`, params `scope=workspace\|all`, `workspace`)* |
| `lib/mcp/builtin/workspace-registry-tools.js` | 72 | 24 | 9 | `wsreg_list`, `wsreg_add`, `wsreg_update`, `wsreg_remove` |
| `lib/mcp/builtin/delegation-tools.js` | 118 | 2 | 7 | *(none — uses `delegation_*`, param `scope=workspace\|all\|tree`)* |
| `lib/mcp/builtin/memory-tools.js` | 40 | 0 | 6 | `wmem_add`, `wmem_list`, `wmem_delete` (aliases `workspace_memory_*`) |
| `lib/mcp/builtin/lesson-tools.js` | 44 | 0 | 6 | *(none — uses `lesson_*`)* |
| `lib/mcp/builtin/watcher-tools.js` | 75 | 4 | 5 | `watcher_*` (aliases `workspace_watcher_*`) |
| `lib/mcp/builtin/apk-tools.js` | 9 | 0 | 4 | *(none — uses `apk_*`)* |
| `lib/mcp/builtin/project-tools.js` | 11 | 31 | 3 | `project_list`, `project_show` |
| `lib/mcp/builtin/android-test-tools.js` | 17 | 1 | 3 | *(none — describes "workspace Android project")* |
| `lib/mcp/builtin/catalog-tools.js` | 39 | 2 | 3 | *(none — `task_list`, `agent_list`)* |
| `lib/mcp/builtin/device-tools.js` | 14 | 0 | 3 | *(none — `device_*`)* |
| `lib/mcp/builtin/apps-tools.js` | 8 | 0 | 2 | *(none — `app_*`, `port_*`)* |
| `lib/mcp/builtin/play-tools.js` | 14 | 1 | 2 | *(none — describes "Android project folder ... inside the chat workspace")* |
| `lib/mcp/builtin/decision-tools.js`, `delegation-settings-tools.js`, `widget-tools.js` | 48 | 0 | 6 | *(2 `description:` lines each)* |
| `lib/mcp/builtin/server-tools.js`, `server-tools-legacy.js`, `chat-settings-tools.js`, `fleet-summary-tools.js`, `operator-run-tools.js`, `usage-control-tools.js`, `billing-tools.js` | 32 | 16 | 7 | *(1 `description:` line each; `billing-tools.js:128` is false positive "projected")* |

### 3.6 `docs/` Top Files

194 of 278 markdown files mention `workspace*` (2,442), `project*` (382), or `projekt*` (40).
Top files by combined mentions (primary targets for Stage 4 documentation pass):

| Document | `workspace*` | `project*` | `projekt*` |
| --- | ---: | ---: | ---: |
| `docs/workspace-watcher.md` | 230 | 23 | 0 |
| `docs/configurable-scouts-acceptance.md` | 130 | 0 | 1 |
| `docs/ARCHITECTURE.md` | 122 | 5 | 0 |
| `docs/projects.md` | 39 | 82 | 0 |
| `docs/settings-scope.md` | 96 | 12 | 0 |
| `docs/mcp/SETUP.md` | 91 | 6 | 0 |
| `docs/todo-worktree-contract.md` | 50 | 33 | 0 |
| `docs/storage-callers.md` | 69 | 1 | 0 |
| `docs/chat-widgets.md` | 52 | 4 | 0 |
| `docs/configurable-scouts.md` | 50 | 0 | 5 |
| `docs/todo-review-contract.md` | 51 | 4 | 0 |
| `docs/mcp/OPERATOR-PLAYBOOK.md` | 50 | 0 | 0 |
| `docs/workspace-watcher-review-gate.md` | 50 | 0 | 0 |
| `docs/voice-control-coverage.md` | 48 | 1 | 0 |
| `docs/docs-module.md` | 45 | 1 | 0 |

---

## 4. Collisions List & Proposed Resolutions (Input for Stages 2–4)

A **collision** occurs wherever `project`/`projekt` currently refers to something other than
the Cretli workspace-project, or where `project` and `workspace` coexist as two competing
concepts in the same flow.

### 4.1 Category A — Separate `Project` Entity vs Workspace Registry

| # | Location (`file:line`) | Current State / Collision | Target Stage & Proposed Resolution |
| --- | --- | --- | --- |
| A1 | `lib/mcp/builtin/project-tools.js:35-75` (`project_list`, `project_show`) vs `lib/mcp/builtin/workspace-registry-tools.js:299-440` (`wsreg_list`, `wsreg_add`, `wsreg_update`, `wsreg_remove`) | Two separate MCP tool families: `wsreg_*` lists/edits registry rows ("projects shown in the workspace picker"), while `project_list`/`project_show` reads `data/projects.json` environments/hosts filtered by `workspaceFolder`. An agent cannot tell why `project_list` returns empty for a registered workspace. | **Stage 2 & 4:** Under v2 (`meta.workspaceModel === "v2"`), every registry row has a paired project record. Update MCP descriptions so both refer to the unified **Project**; add `project_*` aliases for `wsreg_*` or clearly document `project_list`/`project_show` as project environments & hosts while keeping `wsreg_*` working as aliases. |
| A2 | `lib/projects/workspace-model.js:1-34`, `docs/projects.md:24-105` | Unified model v2 (`meta.workspaceModel = "v2"`) already exists in code, but legacy installs still run in split mode (`project.workspaceFolders[]` vs `workspaces.sqlite`), and `CRETLI_WORKSPACE_MODEL_AUTO_MIGRATE=1` is opt-in. | **Stage 2:** Verify migration of live installs (e.g., `Cretli` project ↔ `cretli` workspace) and expose `project*` API aliases alongside `workspace*` without breaking legacy reads. |
| A3 | `app_front/features/projects/projectsPanel.js:31-120`, `app_front/features/projects/workspaceSettingsNotice.js:32-57` | In legacy mode, Settings → Workspace edits workspace folders while the Projects panel edits environments/hosts separately. In v2 mode, `workspaceSettingsNotice.js` hides the old box and shows `projects.unified.settingsMoved` ("Workspace’y są teraz częścią projektów…"). | **Stage 3:** Once v2 is active, remove transitional "workspace vs project" phrasing from `projects.unified.settingsMoved`, `projects.unified.noWorkspace`, `projects.ssh.errors.projectNoWorkspace`, and `projects.workspaceFoldersHint` so the UI speaks of a single **Projekt / Project** with **Foldery / Folders** and **Środowiska / Environments**. |
| A4 | `app_front/features/settings/settingsCategories.js:23`, `app_front/i18n/{pl,en}.js` (`settings.categoryGroup.workspace`, `settings.category.workspace`, `workspace.none`) | Sidebar group says `Workspace i projekty` / `Workspace & projects`, category says `Projekty i foldery` / `Projects & folders`, while `workspace.none` still directs users to `Ustawienia → Workspace` / `Settings → Workspace`. | **Stage 3:** Rename `settings.categoryGroup.workspace` to `Projekty` / `Projects` and update `workspace.none` to point to `Ustawienia → Projekty i foldery` / `Settings → Projects & folders` (or the Projects panel in v2). |

### 4.2 Category B — `project` / `projekt` Meaning "Working Folder / Main Git Repo" (vs Worktree)

| # | Location (`file:line`) | Current State / Collision | Target Stage & Proposed Resolution |
| --- | --- | --- | --- |
| B1 | `lib/mcp/builtin/todo-tools.js:1262,1361,1363,1605`, `lib/messages.js:170,482`, `app_front/i18n/{pl,en}.js` (`todo.executionProject`, `settings.executionModeProject`, `settings.watcherExecutionModeProject`, `chat.newWorktreeNone`, `chat.newTodoWorktreePlanHint`) | `execution_mode = "project"` means "run directly in the repository working directory (without a Git worktree)", contrasted with `"worktree"`. UI says `Katalog projektu` / `Project folder`. | **Stage 3 & 4:** Keep the internal enum value `'project'` unchanged. In UI & MCP descriptions, consistently say **Folder projektu (bez worktree)** / **Project folder (no worktree)** so it clearly refers to the project's working directory on disk, not a separate entity. |
| B2 | `app_front/i18n/{pl,en}.js` (`worktrees.mergeTitle`, `worktrees.mergeStarted`, `worktrees.blocker.workspaceBusy`, `worktrees.blocker.sameBranch`, `git.mainProject`) | Uses `główny projekt` / `main project` to mean the primary Git checkout (as opposed to an isolated task worktree). | **Stage 3:** Clarify as **główny folder projektu** / **main project folder** (or **główne repozytorium projektu** / **main project repository**) where precision matters, while keeping concise labels like `Główny projekt:` / `Main project:` acceptable if unambiguous in the worktree panel. |
| B3 | `app_front/i18n/{pl,en}.js` (`settings.projectRules`, `settings.projectSkills`, `settings.rulesAndAgentsTitle`, `agents.rulesAndAgentsTitle`, `sendBar.contextPicker*Project`, `chat.ctxCfgRepoActive`, `chat.ctxCfgRepoInactive`, `chat.ctxCfgLayer_project`, `chat.ctxCfgDelivery_cretli_channel`), `lib/mcp/builtin/catalog-tools.js:186` | Uses `projekt` / `project` to mean repository-scoped config (`.cursor/rules`, `.agents/skills`, `.cretli/context.json`, `AGENTS.md`) as opposed to global/user config. | **Stage 3 & 4:** **Compatible — keep as `Projekt` / `Project`.** Aligns naturally with the target glossary (project-scoped vs global). |
| B4 | `app_front/i18n/{pl,en}.js` (`settings.localBackups.restoreHint`) | Says `katalog projektu Cretli` / `Cretli project directory` to mean the Cretli server's own installation directory on disk. | **Stage 3:** Rephrase to **katalog instalacji Cretli** / **Cretli installation directory** so it is not confused with the user's active project. |

### 4.3 Category C — `project` / `projekt` Meaning External / Platform Artifact

| # | Location (`file:line`) | Current State / Collision | Target Stage & Proposed Resolution |
| --- | --- | --- | --- |
| C1 | `app_front/i18n/{pl,en}.js` (`android.project`, `android.noWorkspace`, `android.tasksHint`, `androidLab.consentText`, `chat.androidTestConsentText`), `lib/mcp/builtin/android-test-tools.js:48`, `lib/mcp/builtin/play-tools.js:73` | Refers to an Android/Gradle project folder inside a Cretli workspace (e.g., `"Build the Android project ... ({path} in {workspace})"` and `"Projekt wybrany w selektorze workspace"`). | **Stage 3 & 4:** Keep **projekt Android** / **Android project** when specifically referring to the Gradle app, and replace `selektor workspace` / `workspace` with **selektor projektów** / **project** (e.g. `Projekt wybrany w selektorze projektów` / `Project selected in the project picker`). |
| C2 | `app_front/i18n/{pl,en}.js` (`esp32Ota.project`, `esp32Ota.noProjects`, `esp32Ota.usbInstallHint`, `esp32Ota.usbIntro`, `esp32Ota.useStarter`, `esp32Ota.intro`) | PL already says `projekt` (`Program z projektu`, `firmware projektu`), whereas EN mixes `Workspace firmware` / `this workspace` with `project firmware`. | **Stage 3:** Unify EN to **Project firmware** / **this project** to match PL and the glossary. |
| C3 | `app_front/i18n/{pl,en}.js` (`widget.panelIntro`, `widget.step2`) | Mixes two meanings in one sentence: *"Osadź Cretli na stronie projektu. ... Każda instalacja jest przypisana do jednego workspace."* ("project page" = external website, "workspace" = Cretli project). | **Stage 3:** Rephrase external target to **swojej stronie / aplikacji** / **your site / app** (or **stronie docelowej**), and use **projekt** / **project** for the Cretli project binding. |
| C4 | `app_front/i18n/{pl,en}.js` (`usage.claudeRetentionHint`) | *"Ustawienia project i local mają pierwszeństwo."* — refers to Claude Code's native `.claude/settings.json` (`project`) and `.claude/settings.local.json` (`local`) scopes. | **Stage 3:** Keep `project` and `local` in code/quotes as Claude Code scope names (e.g. `` `project` `` / `` `local` ``) — do not translate into Cretli workspace terms. |

### 4.4 Category D — Mixed Sentences & PL/EN Drift

| # | Location (`file:line`) | Current State / Collision | Target Stage & Proposed Resolution |
| --- | --- | --- | --- |
| D1 | `app_front/i18n/pl.js:4875` vs `app_front/i18n/en.js:4875` vs `public/index.html:3919` (`chat.newWorkspaceSection`) | PL already says `Projekt`, EN says `Workspace`, HTML fallback says `Workspace`. | **Stage 3:** Change EN and `public/index.html:3919` fallback to `Project`. |
| D2 | `app_front/features/todo/services/todoAgentStart.js:391`, `app_front/i18n/{pl,en}.js:5543-5545` (`todo.confirmMoveToWorkspace`, `todo.moveFailed`), `lib/mcp/builtin/todo-tools.js:1957-1963` (`todo_move`) | Cross-workspace TODO move uses `workspace'u` / `workspace` in confirmation dialogs and MCP descriptions, whereas the user sees projects in the sidebar/selector. | **Stage 3 & 4:** Update UI copy to **Przenieś do projektu** / **Move to project** (`Przenieść to todo do wybranego projektu…`); update `todo_move` description to say "Move a TODO subtree from this chat's project to another project" while keeping parameter `target_workspace_folder` (optionally adding `target_project` alias in Stage 4). |
| D3 | `app_front/i18n/{pl,en}.js` (`apps.removeHint`, `settings.executionHint`, `settings.externalMcpInstallFolderPlaceholder`, `projects.workspaceFoldersHint`, `projects.unified.noWorkspace`, `projects.ssh.errors.projectNoWorkspace`) | Same string uses both `workspace` and `projekt` (e.g., *"Usunąć „{name}” z tego workspace? Pliki projektu pozostaną bez zmian."*). | **Stage 3:** Replace `workspace` with `projekt` / `project` in all of these strings so each message uses one consistent term. |
| D4 | `app_front/i18n/{pl,en}.js` (`header.*`, `sidebar.*`, `workspace.*`, `todo.*`, `chat.*`, `docs.*`, `decisions.*`, `car.*`, `browser.*`, `quickReplies.*`, `files.*`, `terminal.*`, `tasks.*`, `plans.*`) | ~310 PL / ~320 EN occurrences of `workspace*` in user-visible UI labels. | **Stage 3:** Systematic sweep by feature module (sidebar/header → todo → chat → settings → devices/docs/widgets) against Section 2 glossary, verified by i18n PL/EN parity tests. |

---

## 5. Handoff Checklist for Subsequent Stages

- **Stage 2 (Model & API aliases):** Use Section 4.1 (A1–A2) to confirm `workspaceId` pairing, migration of existing projects (e.g. `Cretli` ↔ `cretli`), and `project*` API aliases while keeping `workspace*` fields intact.
- **Stage 3 (UI PL/EN):** Use Section 2 (glossary), Section 3.2 (section-by-section i18n counts), and Sections 4.1–4.4 (A3–A4, B1–B4, C1–C4, D1–D4) to update `app_front/i18n/{pl,en}.js`, `lib/messages.js`, and `public/index.html` fallbacks without renaming i18n keys.
- **Stage 4 (MCP & Docs):** Use Section 3.5 (MCP files), Section 3.6 (top docs), and A1/B1/C1/D2 to add MCP aliases and update descriptions, docs, README, rules, and skills.
