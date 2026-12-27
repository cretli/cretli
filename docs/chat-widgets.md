# Chat widgets

## Instance contract

Instances have `{ id, chatId, type, props, state, createdAt, expiresAt?, createdBy, resolution? }`. `createdBy` is `tool` (`widget_show`), `marker` or `server` (a server-only type created by the server itself). `resolution` (`{ decision, summary?, decidedAt }`) is written only by the server, once, when an instance moves `live → done | expired` (`store.updateState(id, state, resolution)` / `store.resolve(...)`); it is a small, non-secret outcome so a settled card stays readable after a restart. The type registry lives in `lib/chat-widgets/registry.js`; `props` are small references/options (maximum 4 KiB), never snapshots of live domain data.

Per-type props:

| type | props |
| --- | --- |
| `todo` | `todo_ids` (1 to 20 todo ids), optional `mode`: `card` (default), `list` or `tree` |
| `app` | `app_id`, optional `view`: `status` or `embed` |
| `decision` | `decision_id` |
| `usage` | optional `chat_id` |
| `desktop` | `title` (1–200 znaków), opcjonalny `region: { x, y, w, h }` |
| `android` | `serial` only; scoped through the card chat; screenshot, observe and explicit human control (see [Android devices](android-devices.md#pool-and-chat-live-cards)) |
| `settings` | `section` (an embeddable Settings section, see [Settings](#settings)), optional `tab` of that section |
| `archive` | optional `chat_id` (defaults to the calling chat), optional `reason` (max 300 chars), optional `auto_archive` (boolean) |
| `mcp-app` | `server_id`, `resource_uri` (`ui://…`), `call_id`. Server-only: created when an MCP tool call yields a View, refused by `widget_show` ([mcp-apps.md](mcp-apps.md)) |
| `consent` | `kind`: `port_expose`, `browser_nav`, `chrome_ext_domain`, `chrome_ext_policy`, `chrome_ext_upload`, `device_run`, `android_test_run`, `android_device_access`, `android_device_remove`, `android_device_adopt`, `android_avd_assign` or `widget_trust`; `consent_id`. Server-only: `widget_show` refuses it (`VALIDATION_ERROR`) and the store creates it only with `createdBy: 'server'` |
| `secret_request` | `name` (`^[a-z0-9][a-z0-9._-]{0,63}$`), `label` (1-200 chars), optional `validate`: `single_line` (default), `any` or `url`. Server-only: created by the `secret_request` tool, refused by `widget_show` |
| `external_action` | `server_id`, `server_name`, `source_tool`, `title`, `url`, `origin`; optional `action_id`, `summary`, `cta_label`, `status_tool`, `status_args`. Server-only: created from an external HTTP MCP tool result, refused by `widget_show` |

Unknown keys and values outside these enums are rejected with `invalid_widget_props`.

## External action handoff

An external HTTP MCP tool may return `structuredContent.external_action` or `_meta.external_action` with `title` and `url`, plus optional `summary`, `cta_label`, `action_id`, `status_tool`, and `status_args`. The server creates a card only from these structured result fields; plain text or model output cannot create one. The URL must use HTTP(S), contain no userinfo, and match the configured MCP server's exact origin (scheme, host and port). The browser checks that origin again and opens the URL in a separate tab with `noopener,noreferrer`, without an iframe.

The human can choose **Cancel**, which settles the card as `done/dismissed`. **Done — check** calls the optional `status_tool` on the same server and settles it as `done/completed` only after a structured status explicitly reports completion (`status: "ready"` or `ready: true`, for example). Text alone never confirms completion. If the server omitted `status_tool`, the **Done** button records the human's own completion without a server check. There is no `confirm` override for a card that declares `status_tool`.

Before a status call, the server resolves MCP availability for the card's chat and applies Plan mode tool policy. The tool must also have `readOnlyHint: true` or appear in `toolPolicy.allowInPlan`; destructive or explicitly non-read-only annotations reject it. Calls cannot bypass server tool blocks, chat/workspace scope or the “For automatic agents” restriction. The check and cancel routes require a human owner session; global API authentication enforces CSRF on both POST routes. Widget bearer tokens, MCP integration tokens, agent sessions and Browser agent pages cannot settle the card.

The initial instance store is `data/chat-widgets.json`. `lib/chat-widgets/store.js` replaces it atomically with a same-directory temporary file, file fsync, rename, and directory fsync. The file is private to the server data directory and rejects symlinks or oversized/corrupt content.

## History: markers and `meta/chatWidget`

There are two ways a widget gets into the chat history:

- **`widget_show` posts the stored ID directly.** The server writes one `meta/chatWidget` record using the same writer as consent cards. On success the tool returns a text summary without a marker. If the writer is unavailable or fails, the result includes the original marker for the agent to copy. Human reads of older decision and todo markers can recover one missing run of up to four characters from a unique UUID in the same chat. Actions still require exact IDs.
- **Server-initiated widgets use a `meta/chatWidget` record.** A widget the server creates while a tool call still waits for the human (`consent`, `secret_request`) has no tool result yet. The server appends its own record `{ kind: 'meta', variant: 'chatWidget', payload: JSON.stringify({ widgetId }) }` through `appendChatHistoryEvents(chatId, '', items, callOptions)` with no producer override: the SQLite backend uses its default server producer, the current chat epoch and a reserved clientSeq, the same server write path as `voice_reply`, delegation mailbox and related-chat cards. The record is broadcast with `broadcastChatHistoryUpdate`, so the card shows up in the stream immediately (`app_front/features/chat/sdkEventReplayGuard.js` lists `chatWidget` as server-authored meta; `historyApply.js` renders it). The writer is `lib/chat-widgets/history.js`: an error carrying `details.retryToken` (`history_commit_unknown`, a resumable `history_batch_incomplete`, `history_committed_readback_failed`) is re-driven with the same `callOptions.retryToken` up to 2 times, never as a new append, so no duplicate record; a non-resumable error only logs a warning and the consent keeps working.

The client renders at most one `<cr-chat-widget>` per widget id: a `meta/chatWidget` record whose widget already has a host in the view (an earlier replay or a marker) adds nothing.

Markers are replaced in the rendered markdown by `app_front/features/chat/widgets/widgetMarkers.js`. A marker line is a block: when it shares a paragraph with other lines (markdown `breaks: true` renders "text\nmarker" as one `<p>`), the paragraph is split around the widget and the surrounding text is kept. Markers inside code, and markers wrapped in inline formatting (for example `**…**` spanning the marker line), are left as text, because a block widget there would end up nested in the paragraph.

`cretli-ref todo=<id>` is presentation-only: it renders a Todo widget reference and never creates a server instance.

## Todo widget

The `todo` type is rendered by `app_front/features/chat/widgets/todo/` (`cr-todo-widget`), plugged into `cr-chat-widget`'s type dispatch. A `cretli-ref todo=<id>` line in an assistant message renders as a single `card`, so it works without a tool call, also for external clients and harnesses without the bridge.

- `card`: title, status, priority, the read-only review badge (`review` is server-written), plan state (`none`, `draft`, `approved`): an own approved plan is `approved`, an own unapproved plan is `draft` even under an approved ancestor (with a "parent plan approved" hint and the Approve button, like the Todo panel banner), and a todo without its own plan under an approved ancestor is `approved` (inherited), direct children progress `done/total` and the update time.
- `list`: compact cards, one per id. Several ids in `card` mode render as a list too.
- `tree`: each id as a root with its subtree in `siblingIndex` order; the root starts expanded, deeper nodes expand on demand.
- A deleted, unknown or blocked todo renders a "not found" card instead of an error.

The initial instance read can include the same rows as `GET /api/chat-widgets/todo-resolve` (authenticated human UI only; MCP and embedded widget callers are refused with 403). The server resolves referenced todos against the chat's own workspace (`chatId`) first — never the workspace open in the header — and returns each card with its ancestor chain and subtree slimmed for the widget (full plan text still loads on demand from `GET /api/todos/:id` with explicit workspace scope). When a todo lives in another registered workspace, the browser's **Settings → Chat → Chat widgets → Widgets from other projects** preference controls the behavior: `allow` (shows the card immediately with a project badge), `ask` (default, renders a locked card with a "Show from `<project>`" button), or `block` (chat workspace only). `widget_show` plain-text fallbacks remain strictly scoped to the calling chat's workspace so agents never read other projects. All widgets on the page share one refresh coordinator (`todoWidgetRefresh.js`): the `cretli:todo-changed` window event and settled same-tab writes under `/api/todos` are coalesced into one cache invalidation and one shared re-read per burst. There is no polling. A failed refresh keeps the last data and shows a small note.

Actions are human clicks on the same Todo REST endpoints the Todo panel uses. The widget is the flow's remote control, not only a status display:

- **Stage bar** (full card and tree root): Todo → Plan → Plan review (only on the `sensitive` track) → Approval → Execution `x/y` → Integration. It is computed by the pure model (`resolveTodoWidgetFlow` / `buildTodoWidgetStages` in `todoWidgetModel.js`) from the plan, `review.plan.state`, children progress and the integration state.
- **Integration confirm:** a card whose todo is `awaiting` integration reads the pending `integration` decision card (`GET /api/decisions`) and shows its confirm option as the primary button (*Confirm with commit `<sha>`* or *Confirm integration*), with the option's effect text below. The click is the same human `POST /api/decisions/:id` as in the Decisions panel, without the undo window. No button while the card recommends smart merge or reject.
- **One primary button = the next step** for the effective track (`TODO_WIDGET_PRIMARY_TABLE`): Build plan, Review plan, Approve, Approve and run, Run, Continue, or One more round. Everything else (Show plan stays next to it) is in the **More** menu, so a card has a single row of buttons; on narrow screens the row scrolls instead of wrapping.
- **Approve** is `PATCH /api/todos/:id` with `plan.approvedAt`, like the panel banner; when the plan text is open, `expectedUpdatedAt` is the revision that text was read at, and if the todo changed meanwhile the approval is blocked, the text is re-read and a "plan changed" notice is shown. **Approve and run** is enabled only while the plan text is open, loaded and current; it approves with that CAS revision and only after a successful approval starts the orchestrator once (the new-chat picker, `mode: 'full'`). A refused CAS starts nothing.
- **Track switch** on a root (and on a child that sets its own track): Quick / Standard / Sensitive with a cost line. It sends `PATCH /api/todos/:id` with `track` from the human session (lowering is allowed for a human; agent callers get `track_downgrade_human_only`). It shows the effective track (maximum along the ancestor chain); options below the parent chain's track are disabled ("set by parent"), feedback-derived todos are always sensitive. A child that only inherits shows no switch.
- **Subtasks in the tree** carry no action buttons: title, status, plan/review badges and "Open".
- **Round cap.** For a card with an own draft the widget reads `GET /api/todos/:id/workflow-state` (human session only; agents use `workflow_show`). When the newest workflow row of the todo stopped on the round cap (`rounds_exhausted*`, `closure_rounds_exhausted`) or `same_findings`, the card shows **One more round** (a refine start with `resumeRounds: true`: the server lifts the stop on those rows, as `workflow_update resume_rounds`, clearing `same_findings` too, and tells the refine run to do one more round) and **Approve anyway** (the regular approval with CAS, with a "plan review did not pass" note).
- **Feedback.** After a click the card shows the result ("Approved.", "Started in chat X" with a link to that chat) and the chat that shows the card gets one `meta/todoWidgetAction` history note `{ todoId, action, targetChatId?, track? }` through `POST /api/chat-widgets/todo-action` (human session only). It is written with the same path as `meta/chatWidget` (`lib/chat-widgets/history.js`: an uncertain commit is re-driven with its retry token, never appended twice) and the route remembers the client idempotency key, so a repeated click or retried POST writes one note. The browser renders it as a one-line note; the agent of that chat sees it in `chat_history`.
- Status `ready` / `deferred` on leaves stay in the menu.

The widget changes status, plan approval, track and pending scope proposals through the existing Todo routes. No MCP tool approves a plan: the builtin tools exposed to Cretli agent chats cannot set `plan.approvedAt` (`tests/chat-widget-todo-mcp.test.js`); only the `operator` mode of an external client acting for the human can.

`widget_show` for `todo` returns a plain-text fallback line per id, computed at call time by `lib/chat-widgets/types/todo.js`: `<title> — <status>, plan: <none|draft|approved>, <done>/<total>`, or an explicit not-found line.

## Built-in types

Every built-in type has a props schema (`lib/chat-widgets/registry.js`), a plain-text fallback that `widget_show` returns above the `cretli-widget id=` marker (computed at call time; a failed read never fails the tool), and a native renderer plugged into `cr-chat-widget`'s type dispatch. The pure view models live in `lib/chat-widgets/types/<type>.js` and are shared by the server fallback and the browser renderer. Showing a widget never acts: actions are human clicks on the same REST routes as the matching panel.

| type | renderer | fallback line | refresh |
| --- | --- | --- | --- |
| `todo` | `widgets/todo/` | `<title> — <status>, plan: …, <done>/<total>` | `todosChanged` frame + same-tab `/api/todos` writes |
| `chat` | `widgets/chatLink.js` | `Chat: <id>` | Pass the full `chat_id` from `chat_find`. Only a click opens the conversation through the chat selector. |
| `app` | `widgets/app/` (`cr-app-widget`) | `<name> (<id>) — <status>, ports: <port> listening, health ok, <local link>` | `appsChanged` / `portExposuresChanged` frames (`cretli:apps-changed`) |
| `decision` | `widgets/decision/` (`cr-decision-widget`) | `Decision "<title>" — pending; options: …; recommended: <id>` or `— decided: <id>` | `decisionsChanged` frame (`cr-decisions-changed`) |
| `usage` | `widgets/usage/` (`cr-usage-widget`) | `Usage 7d: …`, `Today: …`, one `Limit …` line per plan window, `Locked: …` | no frame exists for usage totals: read when shown and on the Refresh click, no polling |
| `settings` | `widgets/settings/` (`cr-settings-widget-section`) | `Settings > Network (tab status); Windows helper: ready; findings: …; exposures: 4173 active` | per section; Network re-reads on `appsChanged` / `portExposuresChanged` (`cretli:apps-changed`) |
| `archive` | `widgets/archive/` (`cr-archive-widget`) | `Archive chat "<title>" — active: <reason>` | `cretli:chats-changed` + own actions (Archive now, Check completion, Postpone, Restore) |
| `desktop` | `widgets/desktop/` (`cr-desktop-widget`) | `Pulpit: "<title>" — cały ekran` lub `— wycinek x%,y% w%×h%` | tylko ręczne połączenie; JPEG przez `/ws-desktop` |

### Desktop

Props `{ title, region? }`: tytuł wyjaśnia co kliknąć i po co. `region` to propozycja
wycinka głównego monitora: skończone liczby, `0 <= x,y < 1`, `0.02 <= w,h <= 1`,
`x+w <= 1`, `y+h <= 1`. Nieznane klucze są odrzucane. Agent tworzy wyłącznie
kartę; nie otrzymuje obrazu i nie wysyła wejścia. Fallback nie wywołuje usługi pulpitu.

Człowiek wybiera **Połącz**, potwierdza przejęcie własnej istniejącej sesji,
a następnie osobno **Włącz sterowanie**. Może zmienić wycinek lub otworzyć
Urządzenia. Po utracie sesji karta wymaga ponownego kliknięcia **Połącz**.
Szczegóły wymagań, bezpieczeństwa i rozłączania: [Pulpit](desktop-preview.md#klikalny-wycinek-w-czacie).

### App

Props `{ app_id, view? }`. `view: 'status'` (default) shows one app of the chat workspace's `.cretli/apps.json`: state (the Apps panel labels), declared ports with listener, bind address and health probe, and the local link (`http://127.0.0.1:<port>`) of a listening port. The widget reads `GET /api/apps/status?chatId=<chat>`: the server resolves the chat's own workspace, never the one open in the header. Start, Stop and Restart are human clicks on `POST /api/apps/:id/start|stop|restart?chatId=<chat>`, the same routes (and `lib/apps/service.js` methods) as the Apps panel, so there is no consent card. An app started outside Cretli (`start.external`) is observed only: no buttons. `widget_show` only calls the apps status read; it never starts, stops or restarts an app (`tests/chat-widget-app.test.js`). `view: 'embed'` (a registry app's content in an iframe) is accepted by `widget_show`: the instance is a `cr-app-embed` widget that loads the app through the sandboxed `/widget-proxy` ([apps-and-ports.md](apps-and-ports.md)).

### Decision

Props `{ decision_id }`. `widget_show` accepts any card of the calling chat's workspace, whichever chat created it (for example a card raised by an ephemeral Watcher orchestrator chat); a missing card or one from another workspace is refused with `OUT_OF_SCOPE` and no instance is stored. The check is a read-only, workspace-scoped lookup (`decisionReadInWorkspace` on the MCP client, `readDecisionInWorkspace` in-process, `GET /api/decisions/:id` for the remote client); a client without it falls back to the chat-scoped `decision_request` read. `decision_request { decision_id }` itself keeps its chat scope, and `widget_show` never sends an answer. The widget renders the card with the decision card host shared with the Decisions panel (`app_front/features/decisions/decisionCardHost.js`, used by `cr-decision-stack` too): the same options, recommendation, details, free-text answer, undo window and the one human resolve request `POST /api/decisions/:id` (session + CSRF, see [decision-cards.md](decision-cards.md)). It reads the card like the panel (`GET /api/decisions/:id` in the client workspace) and re-reads it on `decisionsChanged`. Options are drawn by the shared decision options component (see below). A decided card shows the chosen option and who resolved it in the same done line as the panel (a stale or expired card shows `Closed` / `Expired`); the widget then asks its host to reload the instance, and `GET /api/chat-widgets/:id` settles the stored instance (`createDecisionWidgetStateSync`): a decided, stale or superseded card makes it `done`, an expired card `expired`, which broadcasts `chatWidgetChanged`. The answer also shows up in the Decisions panel (answered card and history), because it is the same decision record.

**When to show it.** When work is blocked on a human decision, the agent shows the card instead of only describing it: `decision_request` (its description says so) and then `widget_show { type: "decision", props: { decision_id } }`. A Watcher cycle that reports `blocked` / `needs_human` ends with the widget of the created card in the cycle chat (`decision.id` from the report result; `NEEDS_HUMAN_WIDGET_RULE` in `lib/workspace-watcher-prompt.js`). `todo_show` names the card that holds a leaf in `pending_decision` ([decision-cards.md](decision-cards.md#which-card-holds-a-todo)); because of the workspace scope above, any chat of that workspace can show it as a widget, not only the chat that created it (`createdByChatId`).

**Shared options component.** `app_front/features/decisions/decisionOptions.js` (`renderDecisionOptions`, `renderDecisionOutcome`, `decisionOptionStyles`; DOM-free model in `decisionOptionsModel.js`) is the one look of decision options in the Decisions panel, the `decision` widget and the consent cards:

- the recommended option is the `primary` variant with a "Recommended" / „Zalecane” label, every other option `secondary`;
- `effect` and the continuation (`resume` / `defer` / `none`) sit under the label in the same layout;
- "Another answer…" is a collapsed `<details>` with a `cr-bar-textarea` and its own send button (the draft is kept per card as before);
- a decided card shows "Chosen: <option> · Resolved by: <who>" (`decidedBy.kind`: a person in Cretli, a person through a notification, an automatic rule);
- the options use a grid that falls back to one column on narrow hosts (and always under 600px), with wrapping labels, so there is no horizontal scroll.

Consent cards pass their answers (`once`, `allow`, `deny`) as label-only options without a recommendation (a consent prompt has none, and the card must not nudge towards granting access, so every answer is secondary) and without a free-text field (`tests/chat-widget-decision-options.test.js`).

### Usage

Props `{ chat_id? }`. Read-only: 7-day totals (tokens, measured and estimated USD, runs; limited to one chat when `chat_id` is set), today and this month, plan-limit windows with utilisation and reset time, and active usage-limit lockouts. The data is the same as the MCP tools `usage_summary` (`GET /api/usage/summary?range=7d[&chatId=]`) and `usage_plan_limits` (`GET /api/usage/plan-limits`). A part that cannot be read is shown as unavailable, never as zero. `widget_show` reads the same through the usage control client, so it is refused for delegation children like those tools; the fallback then says the data is unavailable.

### Harness unlock

Props `{ harness }`. Lists the active usage-limit lockouts of one harness (model, quota pool or whole harness, with the reset time) from `GET /api/usage/plan-limits`. Showing it changes nothing; the human's **Unlock** click calls `POST /api/harnesses/:id/usage-limit/clear`, which removes the harness lockouts of the unmanaged account. Lockouts of managed account profiles are cleared in harness diagnostics.

### Settings

Props `{ section, tab?, packageName?, mode?, buildFolder? }` (the last three only for `android-play` tab `auto`). The card embeds one Settings section, so the human finishes a settings step (reinstall the Windows network helper, close an exposure, change the exposure policy) without leaving the chat. Embeddable sections are listed in `SETTINGS_WIDGET_SECTIONS` (`lib/chat-widgets/types/settings.js`); an unknown section or tab is refused by the registry and by `widget_show` (`VALIDATION_ERROR` naming the available ones) before an instance is stored.

| section | tabs | front module |
| --- | --- | --- |
| `connection-network` | `status` (default), `exposures`, `diagnostics`, `policy` | `mountNetworkSettingsEmbed` in `app_front/features/settings/networkSettings.js` |
| `watcher` | `status` (default) | `mountWatcherSettingsEmbed` in `app_front/features/watcher/watcherChatEmbed.js` |
| `android-play` | `import` (default), `auto` | `mountPlayImportEmbed` in `app_front/features/devices/playImportEmbed.js`; `mountPlayAutoEmbed` in `app_front/features/devices/playAutoEmbed.js` (tab `auto`) |
| `connection-devices` | `connect` (default) | `mountAndroidDevicesEmbed` in `app_front/features/devices/androidDevicesEmbed.js` |

| `connection-companion` | `pair` (default) | `mountDevicePairEmbed` in `app_front/features/settings/devicePairEmbed.js` |
- **Same code as the Settings page.** The card mounts the section's own module, with the same REST routes, session and CSRF; the install flow keeps its confirm dialog, the UAC warning and the remote-UI warning. Data, the policy draft and the install progress are shared with the Settings page; each card keeps its own tab (in memory, never the page's remembered tab), its own Save button on the policy tab and its own confirm dialog. "Open in Settings" goes to the same section.
- **Light DOM.** Settings sections are styled by the global stylesheet, which the card's shadow root would isolate. `cr-chat-widget` therefore renders the header (section name, "Open in Settings") in its shadow root and the section into a light-DOM child slotted as `light` (`lightRenderers` in `cr-chat-widget.js`); the light part follows the card's interactive state (`inert` when the instance is not live).
- **Watcher: the chat's own workspace.** The `watcher` card is the Todo tab's Watcher bar (mode select, status line, pause/resume, orchestrator chat links, "Why?" decision log), but every instance is self-contained and sends `chatId` with each request (`GET`/`PATCH /api/workspace-watcher`, `POST /api/workspace-watcher/pause|resume`), so the workspace-scope middleware resolves the workspace stored on that chat, never the header's. It refreshes on the `watcherChanged` live signal. The full Workspace Watcher settings (policy, Scout, actions) stay on the Settings page ("Open in Settings").
- **Google Play: bulk key import.** The `android-play` card is the bulk import of upload keys from `CRETLI_PLAY_IMPORT_DIR` (see [Google Play](android-google-play.md#bulk-import-from-the-import-folder)). It loads nothing until the human clicks "Check import folder"; the approval is one more click. Both calls are the owner-only Play routes, so the card works only in the owner's own browser session and an agent can show it but never press it.
- **Google Play: auto-approval and trusted build folders (`auto` tab).** Instead of pointing the human at Settings, the agent shows `settings { section: 'android-play', tab: 'auto', packageName, mode, buildFolder }`; the card is prefilled with that proposal (`packageName` like `com.example.app`, `mode` one of `prepare5s|30m|1h|4h|eod|permanent`, `buildFolder` an absolute path such as `/path/to/project`; validated by `isValidSettingsWidgetProps`) and shows the current state. Every write is the human's click on the owner-only routes `/api/devices/android/play/auto-approve` and `/auto-approve/build-folders` (owner session + CSRF + `humanBrowser`), with the same protection as Settings > Google Play and no new route; there is no passkey step-up (tracked separately). Every request carries the card's `chatId`, so it targets the chat's own workspace folder, not the project picked in the header. Modes broader than `prepare5s` (timed and permanent, which also approve publishing) send no PUT until an extra confirmation is ticked, and changing the package or the folder in the card (or a new proposal) resets the mode to `prepare5s` and clears the worktree option and the confirmation.
- **Android: connect a device.** The `connection-devices` card holds the [USB helper installer](android-usb-adb-helper.md) (only when the chat is open in the Crejt Cretli app on the phone that holds the cable; elsewhere a hint says so) and the Wireless debugging pairing wizard. It reads the chat's own workspace from `GET /api/devices/android/fleet?chatId=` (`workspace` in the reply) and passes it to every later call, so the header project does not matter. Devices the project already has are listed with their **Projects** choice, a newly connected one first. **Add to pool** puts a device in the test pool. Installing, pairing and adding are the human's clicks on the owner-only routes.
- **Phone app: sign in a new phone.** The `connection-companion` card holds one button, **Pair new phone**, which opens the same dialog as Settings > Companion. Showing the card mints nothing: the one-time code signs a phone in to the owner's account, so it comes from the owner-only `POST /api/auth/device-pair` on the human's click, stays in that browser's memory and is wiped when the dialog closes or the code expires. It is not the QR of `connection-devices`, which is for Android Wireless debugging and which the app refuses.
- **Showing never changes a setting.** For `watcher`, `widget_show` reads the calling chat workspace's Watcher view (mode, pause, stop reason, live cycles, ready count) for its fallback line. For `android-play` it lists only the app folder names of the import directory (no file is opened, nothing is previewed). For `connection-network` it reads the cached network report (`stale: true`, no forced collection) and the exposure list for its fallback line; a failed read only degrades that line.
- **Adding a section**: add it to `SETTINGS_WIDGET_SECTIONS` (tabs, label key), give its module a `mount(root, { tab, chatId }) => unmount` that does not collide with the Settings page root, and register the loader in `SECTION_MOUNTS` (`app_front/features/chat/widgets/settings/cr-settings-widget-section.js`); `tests/chat-widget-settings.test.js` checks that both lists agree.

## Custom widgets

A custom widget is a package of static files that renders in the chat as type `custom:<id>`,
without changing Cretli. An agent creates one by writing files (there is no separate tool) and
shows it with `widget_show { type: "custom:<id>", props }`.

- **Where**: `.cretli/widgets/<id>/` of the chat's workspace, or `widgets/<id>/` in the Cretli
  data directory (global, per user). A workspace package wins over a global one with the same id.
- **Manifest** `widget.json`: `{ id, title, description?, version?, entry?: "index.html",
  propsSchema?, permissions?: { tools?: [...], csp?: { connectDomains?, resourceDomains?,
  frameDomains?, baseUriDomains? } }, height? }`. `id` equals the directory name
  (`^[a-z0-9][a-z0-9-]{0,62}$`); `entry` is an `.html` file inside the package; `tools` names
  builtin Cretli tools only (`secret_request`, `server_restart`, `chat_delete`, `widget_show` and
  operator-only tools are never available); CSP sources are plain `https`/`wss` origins and never
  Cretli itself, `localhost` or private addresses. Without `csp` the widget has no network access.
  Unknown fields are errors. The format is meant to be listed later as `contributes.widgets` of a
  plugin without changes.
- **Limits**: 64 files, 1 MiB per file, 2 MiB per package, 5 directory levels; file names use
  letters, digits, `.`, `_` and `-` and do not start with `.` or `-`.
- **Tools**: `widget_list` (built-in types, packages with validity/tools/hash, apps with a
  `widget`) and `widget_validate { id }` (manifest errors, missing entry, tools outside the
  catalog, invalid CSP, symlinks, limits) are read-only MCP tools.
- **Settings → Chat → Custom widgets** lists the packages of the active workspace and the global
  ones: validity and errors, enable/disable, the recorded trust decision with revoke (also of the
  tools consent) and a preview of the manifest, tools, network domains, files and hash. The
  preview never runs package code. (The separate "Widgets" settings are the website embed.)

### Trust and snapshots

A package is untrusted content (a repository can ship one), so:

1. **Strict read.** Every entry is checked with `lstat`; a symlink anywhere, a hard-linked file,
   a special or hidden file, or a `.cretli/widgets` / package directory that resolves elsewhere
   fails validation. Nothing is followed or skipped silently.
2. **Hash of all files.** The package hash is SHA-256 over every file: sorted relative path, byte
   length and content. Any change of any file (also a script only loaded by `index.html`) is a
   new hash.
3. **Consent per (workspace, id, hash).** Every version needs the human's answer in a
   `widget_trust` card that names the package, its tools and warns that it is code from the
   package files. `kind: "custom"`, subject `workspace <dir> <id>`; a **global** package reads and
   changes the data of the workspace it is shown in, so its consent subject names that workspace
   too (`global <id> workspace <dir>`): a grant in workspace A never applies in workspace B for
   the same hash. The Settings on/off toggle stays one per package (`global <id>`). The widget
   itself can never create or answer a decision.
4. **Snapshot.** After consent the server copies exactly the bytes that produced the approved
   hash to `data/chat-widgets/approved/<hash>/files/` and the frame is served **only** from that
   snapshot (re-hashed on read; a tampered snapshot is never served). Editing the workspace copy
   changes nothing that runs: a new instance asks again before it renders. The `custom` consent
   kind keeps one decision **per approved version** (up to 8 per subject): approving v2 does not
   invalidate v1, an instance bound to v1 keeps being served from v1's snapshot while v1's
   consent exists, and revoking v1 in Settings ends only v1's sessions. `mcp-app` and `app`
   consents keep one record per subject.
5. **Serving.** `POST /api/chat-widgets/:id/custom-frame` (session token) opens a static instance
   of the widget proxy (`/widget-proxy/<instance>/<entry>`, one-time launch token, CSP from the
   approved manifest plus a `sandbox` directive). A request path selects a file of the snapshot by
   exact name: no filesystem access, no directory listing, dot segments, encoded separators and
   NUL are refused, only GET/HEAD. The frame is `sandbox="allow-scripts allow-forms"`, never
   `allow-same-origin`.

Turning a package off in Settings kills its sessions and the widget shows a short note.

### Tools from widgets

Custom packages and app embeds (`app`, view `embed`, see
[apps-and-ports.md](apps-and-ports.md)) call builtin Cretli tools with the MCP Apps bridge
(`tools/call` over `postMessage`). The server's shared gate
(`lib/chat-widgets/custom/tool-gate.js`) decides every call again, without caching:

| | custom package | app embed |
| --- | --- | --- |
| tool list | `permissions.tools` of the **approved snapshot**'s manifest | `widget.permissions.tools` of the current `.cretli/apps.json` |
| consent | the package consent of the session's hash must still be granted | `{ kind: "app", subject: "widget <workspace> <appId>", hash of { port, path, permissions } }`; the first call opens the card (`consent_required`) |
| `readOnly` tools | run | run after consent |
| mutating tools | only after a separate per-widget card (`<subject> tools`, same hash) | always refused (`tool_mutating_forbidden`) |

Tools of external MCP servers are not reachable. Only an explicit **allowlist** of builtin tools
can be named in a manifest or called (deny by default, `lib/chat-widgets/custom/tool-scope.js`):
`todo_list`, `todo_show`, `todo_next_ready`, `todo_create`, `todo_update`, `doc_list`, `doc_search`,
`doc_read`, `doc_backlinks`, `app_list`, `model_list`,
`harness_list`, `wmem_list`, `wmem_add`, `wmem_delete`, `chat_list`. Every other tool is not
available to widgets because it cannot be scoped to the widget's workspace: it takes host, device,
port, process or browser ids, global ids of other workspaces, arbitrary paths, `scope: "all"`
selectors or acts on other chats (for example `todo_move`, `chat_show`/`chat_history`/`chat_find`,
`usage_*`, `wsreg_*`, `app_status` (its result carries the host-wide orphan scan: listening ports with pid, command and kill hint; `refresh` rescans), `watcher_status` (server-wide start-gate and agent state), `lesson_*`, `browser_*`, `chrome_*`, `device_*`, `delegation_*`, `port_*`,
`server_*`, `apk_*`, `android_*`, `billing_*`).

**Workspace pinning.** The widget's workspace is read from the chat record on the server, never
from the arguments. `wmem_*` pin `workspace_folder` to it (an explicit folder is accepted only when
it is that same folder, otherwise `tool_scope_violation`), `chat_list` pins `scope` to `workspace`
and refuses `workspace`, `todo_create` / `todo_update` refuse `orchestrator_chat_id` and
attachments anywhere in the arguments. A test scans the input schema of every allowed tool and
fails when a scope-like parameter (workspace, folder, path, chat, scope, ...) is not classified. Results are checked too: a test runs every allowed read tool in workspace A while workspace B holds todos, memory, chats, notes and an app with a listening port, and asserts none of B's data, ports or the process id appear. `model_list` and `harness_list` return the user's global catalogs, not workspace data. Arguments nested deeper than 12 levels are refused (`tool_scope_violation`) rather than scanned partially.

**Argument validation.** Before the handler runs, the arguments are validated against the tool's
`inputSchema` (`schema-validate.js`: types, `required`, `enum`, ranges, lengths, `items`, nested
properties, `additionalProperties`; unknown top-level keys are rejected). A failure answers 400
`tool_arguments_invalid`; the audit row keeps key names only, never values.

**Chat mode.** Consent and the chat's mode are independent: a mutating tool is refused with
`plan_mode_denied` (403, no trust card) unless the chat's CURRENT mode, read from the chat record
on every call, is Agent. Plan and Ask chats can still call read-only tools.

**Host paths in results.** Tool results are written for agents and carry absolute paths (for example `todo_show` returns `execution_protocol_path` into the Cretli install). On the widget path only (`lib/chat-widgets/custom/result-sanitize.js`) that key and the text lines that print it are dropped, and the Cretli install root, the data directory, the widget's own workspace folder and the home directory are replaced by `<cretli>`, `<data>`, `<workspace>` and `~` in every string of the result. Object keys are sanitized too (keys that collapse to one name keep both, the later one gets a `~2` suffix), replacement only happens on path-component boundaries (`<dir>/x` is replaced, `<dir>lication` is not), and the sanitizer fails closed: subtrees deeper than 24 levels, values past 20000 nodes and cycles are replaced by a `[redacted: too deep|too large|cycle]` marker. Agents calling the same tools see no change.

**Result size.** A tool result over 512 KiB (serialized) is refused with 413
`tool_result_too_large`, for every tool.

The tool runs in the chat's registered workspace, taken from the chat record on the server;
read-only calls run in the catalog's read-only mode, so a mutating handler is refused there too. Refusals answer `-32001`
(`-32004` while a consent card waits); every call and refusal is written to the widget audit log
with the same rules as MCP Apps: argument values only after the tool's schema is known (redacted),
key names only otherwise. The `tools/call` rate limit is shared with MCP Apps.

**Threat model.** For a package the consent covers code: what runs is exactly the approved
snapshot. For an app the consent covers permissions, not code: the app's live process serves the
frame, and the data its tools read can leave Cretli through the app's own backend.

### Example: ready todos with an Open button

`.cretli/widgets/todo-ready/widget.json`:

```json
{
  "id": "todo-ready",
  "title": "Ready todos",
  "description": "Todos in status ready with an Open button.",
  "entry": "index.html",
  "height": 260,
  "permissions": { "tools": ["todo_list"] }
}
```

`index.html`:

```html
<!doctype html>
<html><head><meta charset="utf-8"><link rel="stylesheet" href="style.css"></head>
<body><h1>Ready todos</h1><ul id="list"><li>Loading...</li></ul><script src="main.js"></script></body></html>
```

`main.js` (`style.css` is any stylesheet):

```js
let nextId = 1;
const pending = new Map();
window.addEventListener('message', (event) => {
  const msg = event.data;
  if (event.source !== window.parent || !msg || msg.jsonrpc !== '2.0' || !pending.has(msg.id)) return;
  const { resolve, reject } = pending.get(msg.id);
  pending.delete(msg.id);
  if (msg.error) reject(msg.error); else resolve(msg.result);
});
function request(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
  });
}
async function load() {
  const list = document.getElementById('list');
  try {
    const result = await request('tools/call', { name: 'todo_list', arguments: { status: 'ready', fields: ['id', 'title', 'status'] } });
    const items = (result.structuredContent && result.structuredContent.items) || [];
    list.replaceChildren(...items.map((todo) => {
      const li = document.createElement('li');
      const title = document.createElement('span');
      title.textContent = todo.title;
      const open = document.createElement('button');
      open.textContent = 'Open';
      // Inserted into the chat composer (never sent automatically): the agent loads the todo.
      open.addEventListener('click', () => request('ui/message', { role: 'user', content: [{ type: 'text', text: 'cretli-ref todo=' + todo.id }] }));
      li.append(title, open);
      return li;
    }));
    if (!items.length) list.textContent = 'No ready todos';
  } catch (error) {
    list.textContent = 'Error ' + (error && error.code);
  }
}
load();
```

Then `widget_validate { id: "todo-ready" }` and `widget_show { type: "custom:todo-ready", props: {} }`.
The same package runs in `tests/e2e/chat-widgets.spec.js`. Tests:
`tests/chat-widget-custom-*.test.js`.

## Consent widget

One `consent` type replaces the three cards that used to be docked above the send bar (`cr-expose-consent`, `cr-browser-consent`, `cr-device-run-consent`) and also backs Android consents (`android_test_run`, `android_device_access`, `android_device_remove`) and `widget_trust`. The consent registries stay the source of truth (`lib/port-exposure/expose-consent.js`, `lib/browser/navigation-consent.js`, `lib/devices/run-consent.js`, `lib/android/test-consent.js`, `lib/android/device-access-consent.js`, `lib/android/device-remove-consent.js` (answers `approve`/`deny` only, runs `fleet.remove` on approve), `lib/android/play/requests.js` (`play_release`, answers `approve`/`deny`, plus `approve_trust` when the card offers build folders to trust, route `POST /api/devices/android/play/consents/:id`, see [docs/android-google-play.md](android-google-play.md#releasing-from-chat)), `lib/chat-widgets/security/consent.js`); each exposes `get(id)` and `observe(fn)`, and `lib/chat-widgets/types/consent.js` (the consent widget bridge) reacts to them: A registry may also emit `{ type: 'result', id, chatId, result: 'running' | 'done' | 'failed', error? }` after the human answer (today `play_release`): the bridge adds `result`/`error` to the settled `resolution` without changing the decision, and drops a stored `running` on read when `isRunning(id)` is false (server restart).

- **create**: a server-only instance with props `{ kind, consent_id }` (references only, no port, origin or reason in props) and one `meta/chatWidget` record, so the card is in the stream while the tool waits;
- **settle** (answer, timeout, archived chat): `done` (or `expired` on a timeout) with `resolution { decision: once | allow | deny | timeout, summary, decidedAt }`, where `summary` is `port <n>`, the origin, or `<script> — <device>`; one `chatWidgetChanged` frame follows.

Operator prompts (`operator:<clientId>`) and device runs started without a chat never become a chat widget: the Apps panel keeps `cr-expose-consent` for operators, and the global Browser dialog and the Devices panel keep their own frames (`portExposeConsentChanged`, `browserConsentChanged`, `deviceRunConsentChanged`).

`GET /api/chat-widgets/:id` (and the list) adds `consent` to a live instance: the prompt's presentation data read by `consent_id` from its registry (`port`, `reason`, `ttlMs`, `origin`, `deviceLabel`, `scriptPath`, `hash`, `expiresAt`), only after checking that the prompt belongs to the same `chatId` as the instance; another chat's prompt returns `consent: null` with `consentError: 'forbidden_chat'` and never settles the instance. A live instance whose prompt is gone (the registries are in memory, so after a server restart) is settled as `expired` with decision `unavailable`.

The renderer is `app_front/features/chat/widgets/consent/` (`cr-consent-widget`). Its buttons come from the shared decision options component (see [Decision](#decision)) and are human clicks on the existing routes with the UI session and CSRF: `POST /api/port-exposures/consent/:id` (`once | session | allow | deny`), `POST /api/browser/consent/:id` (`once | allow | deny`), `POST /api/devices/chat-run-consents/:consentId` (`once | deny`), `POST /api/devices/android/test-consents/:consentId` (`once | deny`), `POST /api/devices/android/access-consents/:consentId` (`once | session | hours8 | hours24 | permanent | deny`), `POST /api/devices/android/adopt-consents/:consentId` (`approve | deny`), and `POST /api/chat-widget-security/consent/:id` (`once | allow | deny`), each with `{ chatId, decision }`. A settled instance keeps its place in the history and `cr-chat-widget` shows the recorded `resolution`, compact (one result line) or expanded (the inert card with the result line) per the Settings option.

The pinned stack at the top of the transcript includes one shortcut per offscreen live action in `cr-pending-actions-bar`. Each row targets its own widget ID. Play rows include the package and version code when available. It reads `GET /api/chat-widgets?chatId=…&view=actions`, tracks card visibility with an IntersectionObserver and uses the loaded card title when available. It hides when no pending actions remain offscreen. Live action headers stay visible below the stack while scrolling through a long card.

Settings → Chat → **Chat widgets** (browser-local, `localStorage`, `app_front/features/chat/chatSettingsPrefs.js`): `cretli-chat-widget-resolved-style` (`compact` default, or `expanded`) and `cretli-chat-widget-pending-bar` (`'0'` hides the shortcut).

## Secret request

`secret_request { name, label, validate?, wait_ms? }` (builtin MCP tool, `lib/mcp/builtin/widget-tools.js`) asks the human for a secret (API token, password, OAuth return URL) without it passing through the transcript. Never ask the human to paste a secret into the chat; use this tool.

- **Target.** Always `data/secrets/<name>` in the server data directory. `name` must match `^[a-z0-9][a-z0-9._-]{0,63}$`: a file name, not a path, so `/`, `\`, `..` and leading dots are refused with `VALIDATION_ERROR`, and so is any `target` / `path` / `file` argument. The agent cannot point the write at a Cretli state file or a repository file. `data/secrets/` is created with mode 0700 and must not be a symlink.
- **Card.** The tool creates a server-only `secret_request` instance (`createdBy: 'server'`, props `{ name, label, validate? }`) and appends a `meta/chatWidget` record (see [History](#history-markers-and-metachatwidget)). The renderer (`app_front/features/chat/widgets/secret/`, `cr-secret-request-widget`, no iframe) shows the label, the target, a masked field (`type=password`, `autocomplete=off`), a "Replace the existing file" checkbox when the file exists, Save and Cancel. The value is read from the field only on Save, sent once and cleared; it is never kept in component state.
- **Side channel.** `POST /api/chat-widgets/:instanceId/secret` with `{ token, chatId?, action: 'store' | 'cancel', value?, replace? }` (`lib/chat-widgets/secret-route.js`). It needs a human UI caller (`isSecretHumanCaller` in `lib/chat-widgets/secret-route.js`): an owner-capable cookie session (`isBrowserOwnerSessionActive`) plus CSRF from the global `requireAuth`. Widget bearer tokens, MCP integration tokens, agent login sessions (`x-cretli-agent: 1`), Browser preview (self-login) sessions and any request from a page an agent Browser drives (`x-cretli-browser-agent-page`) get 401. The token is a random one-time token per instance, held in server memory only and handed out only in `GET /api/chat-widgets` / `GET /api/chat-widgets/:id` (as `secret: { token, expiresAt, exists }`) to that same human UI caller; any other reader gets `secret: { expiresAt, exists }` without a token, so the agent cannot fill in, replace or cancel its own request through the built-in Browser; it is never stored in `data/chat-widgets.json`, props, the history or the tool result. An unknown instance, a foreign token, another chat, or a token already used answers 401 (`invalid_secret_token`). A rejected value (empty, multi-line for `single_line`, not an http(s) URL for `url`, over 16 KiB) answers 422 and keeps the token so the human can correct it.
- **Write.** `writeTextAtomic(file, value, 'utf8', { mode: 0o600 })` (`lib/persist/atomic-write.js`): an exclusive temporary file created with mode 0600, fsync, rename. An existing file is not overwritten unless `replace: true` (the human ticked Replace); otherwise 409 `secret_exists` and nothing is written; the card then re-reads the instance, so the Replace checkbox appears even when the file was created after the card opened. A target that is a symlink or not a regular file is refused (409 `secret_target_unsafe`) even with Replace.
- **Outcome.** The response, the instance `resolution` and the tool result carry only `{ stored, name, length, fingerprint }`: `fingerprint` is the SHA-256 of the value truncated to 8 hex characters, `length` the stored string length (UTF-16 code units, after trimming for `single_line` and `url`). The resolution is `{ decision: 'stored', summary: '<name> · <length> chars · sha256:<fingerprint>' }`, so the chat shows only this confirmation.
- **Cancel and timeout.** Cancel (`action: 'cancel'`) and the timeout (10 minutes) both settle the instance `expired` (`decision: 'cancelled'` or `'timeout'`) and consume the token; no file is written. A live instance the server does not know after a restart (tokens live in memory) is settled `expired` / `unavailable` on the next read.
- **Waiting.** The tool waits up to `wait_ms` (default 25 s, max 55 s) for the human. While the card is open it returns `{ stored: false, state: 'pending', expiresAt }`; calling it again with the same name keeps waiting on the same card. The first call after the outcome returns it; the next call opens a new card.
- **Redaction net.** `lib/secret-scan.js` exports `redactSecretText(text, literals?)` and `redactSecretValue(value, literals?)`: they mask live-looking token patterns and given literal values (also JSON-escaped) as `[REDACTED:<id>]`. The secret bridge passes every warning detail through it, and the side-channel route masks the submitted value in anything it logs. The WS frames of this widget carry only ids: `chatWidgetChanged { chatId, widgetId }` and the `meta/chatWidget` history record `{ widgetId }`.
- **E2E hook.** With `CRETLI_TEST_SECRET_REQUEST_HOOK=1` (set only by the e2e server in `playwright.config.js`, never on a user process) the server also registers `POST /api/test/chat-widgets/secret-request { chatId, workspaceFolder, name, label, validate?, wait_ms? }`, which runs the real `secret_request` tool handler for that chat and returns its result, behind the same human-caller check as the side channel. `tests/e2e/chat-widgets.spec.js` uses it to drive tool → card → typed value → `data/secrets/<name>` (mode 0600) → fingerprint-only confirmation with nothing stubbed.

**Threat-model boundary.** The widget keeps the secret out of the model context, the chat transcript (history database and its sidecar files), the instance store, server logs, WS frames and the tool result; `tests/chat-widget-secret-leak.test.js` searches all of them for a marker value after a real write. It does **not** protect the secret from the file system: the value lives on disk in `data/secrets/<name>` (mode 0600, owned by the server user). An agent or a process that can read files under the Cretli data directory as that user (a harness with shell or file access, for example) can read it. Use the file from a tool or app that needs it, and treat `data/secrets/` like any other credential store on that machine.

## API and live updates

- `GET /api/chat-widgets?chatId=<id>` lists instances for the chat.
- `GET /api/chat-widgets/:id?chatId=<id>` loads one instance, enforcing chat ownership.
- On a cold mount the human UI adds `includeData=1` and the workspace scope. For Todo and decision cards the server can return `{ item, resolved }` using the stored references and the same workspace policy as the standalone resolvers. Explicit reveals still require a separate request. MCP and embedded widget callers receive no inline resolution. If resolution fails or the server only returns `item`, the renderer uses its standalone endpoint.
- The page caches resolver results separately from instance metadata, keyed by chat, references, workspace, policy and reveal state. Remounts can show lean Todo rows while sharing the pending detail read. Manual refresh bypasses both caches. A single resolution request shares one sibling snapshot per workspace for subtask start checks.
- Both reads pass each instance through the optional `syncItem` hook of `registerChatWidgetRoutes` (wired in `lib/register-app-routes.js`; it settles `decision` instances whose card is settled and adds the one-time token to a live `secret_request` instance for a human UI caller only; `syncItem` gets the request as its second argument) and then through the consent bridge (`consent` option, the process-wide bridge by default), which enriches or settles `consent` instances.
- `POST /api/chat-widgets/:instanceId/secret` is the side channel of the `secret_request` widget (see [Secret request](#secret-request)).
- `chatWidgetChanged` carries only chat and instance identifiers; the browser reloads the instance over the authenticated API.

Unknown front-end widget types show an unavailable card with the persisted type and instance id as fallback text.

## Todo plans and tracks

When the user says “save as a todo”, save a meaningful body and a draft through
`todo_update` with `patch.plan.markdown`. Propose `track` on creation:
`quick` for small work, `standard` by default, `sensitive` for approval/security
or other high-risk work. Effective track is the maximum along the ancestor chain;
feedback-derived work is always sensitive. Agents may raise it, but only humans
may lower it, including by moving a subtree.

Quick work gets a draft directly; standard work uses a planner. Sensitive work
uses plan refinement when the review phase is enabled and requires two independent
code review PASSes per leaf plus a final root code review. `review=false` disables
plan review only; code review belongs to `implement`.

Textual approval in chat never opens the plan gate. Show the todo tree widget
with its human approval action, and only if automatic posting fails, finish with the returned
`cretli-widget id=` marker. Never set `plan.approvedAt` from an agent tool.

### Scope proposals and expired approval

A leaf with a pending scope request shows its proposed files and Accept scope /
Reject buttons. They use the Todo panel's `POST /api/todos/:id/scope-request/accept`
and `/reject` routes with the displayed revision (`expectedUpdatedAt`) and the
card's explicit workspace. Accept sends all proposed files; reject sends an empty
optional reason. Both refresh the widget, including after a conflict.

The resolver omits scope proposals and changelog text, so the widget additionally
reads only each displayed target via `GET /api/todos/:id`; locked cross-workspace
references and descendant trees are not fetched. Plan approvals append a stable
`[plan-approved]` note to the todo changelog. When a later plan revision has no
`approvedAt`, the model uses that earlier note to show
`chatWidgets.todo.planApprovalExpired` ("Plan changed after approval — approve
again") instead of an unexplained draft. Old plans without an approval note
remain ordinary drafts; there is no history migration.

## Cross-harness verification matrix

The matrix belongs to leaf `71b0cc26-ec99-4c79-928d-166610253215` of the
approved widget plan v10. A backend PASS is not a browser or adapter PASS.
`PENDING` is an outstanding mandatory check, never an exception or an implied PASS.

### Which harnesses get cells

`tests/e2e/chat-widgets-matrix.spec.js` holds no harness list. It reads the
registry the server would build at boot (built-ins plus the selected repo
plugins, `CRETLI_OPTIONAL_HARNESSES`) and generates:

- for every harness with a managed tool loop (adapter `callControl: 'managed'`):
  a backend pipeline cell and a browser replay cell, both with a scripted model;
- for every other harness: a model-driven `@live` cell.

A guard test fails when the test server offers a chat harness that has no cell.
In a `@live` run a core harness (`claude`, `sdk`, `codex`) that is disabled or
lacks credentials fails; a plugin harness is skipped only when the test server
does not have it enabled.

`widget_show` plus `cretli-ref todo=` is mandatory for every enabled harness with
the Cretli MCP bridge. External `ui://` is mandatory for core and managed
harnesses.

### What a cell asserts

- Todo widgets: exactly one `todo` instance with `createdBy: 'tool'`, its visible
  card inside the tool block, and a visible card from the `cretli-ref todo=` line.
  Two printed markers cannot pass without `widget_show`, and a model that echoes
  the `cretli-widget id=` line does not break the count.
- `ui://` Views: the nested View documents hold the fixture content for both
  `ui://fx/def.html` and `ui://fx/result.html` (a visible but empty iframe fails),
  with no host alert or trust fallback.
- No page error, console error or failed widget/View request.
- All of the above again after a page reload.

The browser cells set the chat to the full activity display and open the tool
blocks that hold a widget. In the default compact display those widgets are only
shown after a click on the tool tile, which the matrix does not cover.

The managed pipeline cells run the production `runLlmToolLoop`, builtin
`widget_show`, external MCP stdio tools (definition-only and result-only
`_meta.ui`), resource reads, sidecar storage and durable widget creation. They do
not exercise provider adapters or their WebSocket rooms. The replay cells feed
those events through the real history API on an OpenCode carrier chat; they do
not claim live WebSocket coverage.

### Results

Revision: `b915c3f29` plus the uncommitted changes of this leaf. The browser
column cells of the managed harnesses are replay results (see above), not live
WebSocket runs.

| Harness | Cell type | Backend pipeline (2026-12-10) | `widget_show` + `cretli-ref todo=` in browser | External `ui://` in browser |
| --- | --- | --- | --- | --- |
| `openrouter` (managed) | scripted | PASS | PASS (1) | PASS (1) |
| `mistral` (managed) | scripted | PASS | PASS (1) | PASS (1) |
| `zai` (managed) | scripted | PASS | PASS (1) | PASS (1) |
| `mimo` (managed) | scripted | PASS | PASS (1) | PASS (1) |
| `claude` (core) | `@live` | n/a | PENDING (2) | PENDING (2, 3) |
| `sdk` (core) | `@live` | n/a | PENDING (2) | PENDING (2, 3) |
| `codex` (core) | `@live` | n/a | PENDING (2) | PENDING (2, 3) |
| `opencode` (plugin) | `@live` | n/a | PENDING (2) | exception (4) |
| `codebuddy` (plugin) | `@live` | n/a | PENDING (2) | exception (4) |
| `deepseek` (plugin) | `@live` | n/a | PENDING (2) | exception (4) |
| `qwen` (plugin) | `@live` | n/a | PENDING (2) | exception (4) |
| `antigravity` (plugin) | `@live` | n/a | PENDING (2) | exception (4) |

1. Run on 2026-12-10, replay after reload included. `openrouter` passed in a run
   of all four replay cells; the other three hit Chromium crashes there (the test
   machine was out of swap) and passed when run one at a time (`--grep
   "replay in browser: <harness>"`).
2. Needs real credentials; not run. POST_INTEGRATION, run by the maintainer.
3. Needs the bridge `ui://` capture of leaf 11
   (`lib/agent-harness/bridge-ui-resolver.ts`), which is not part of the revision
   above. Run after integration.
4. Plugin event pipelines do not claim the bridge capture, so their tool calls
   carry no `tool_call.ui`. Follow-up:
   `cretli-ref todo=d281f1c8-188c-469b-a3c3-738eb2c5fffd`.

Recorded artifact of the backend run (the `managed-matrix` lines it prints; the
full events are attached to the local Playwright report):

```text
managed-matrix {"harness":"openrouter","widget_show":"PASS","ui_definition":"PASS","ui_result":"PASS","marker_emitted":"PASS","boundary":"production loop -> MCP stdio -> durable widget store; no browser rendering"}
managed-matrix {"harness":"mistral","widget_show":"PASS","ui_definition":"PASS","ui_result":"PASS","marker_emitted":"PASS","boundary":"production loop -> MCP stdio -> durable widget store; no browser rendering"}
managed-matrix {"harness":"zai","widget_show":"PASS","ui_definition":"PASS","ui_result":"PASS","marker_emitted":"PASS","boundary":"production loop -> MCP stdio -> durable widget store; no browser rendering"}
managed-matrix {"harness":"mimo","widget_show":"PASS","ui_definition":"PASS","ui_result":"PASS","marker_emitted":"PASS","boundary":"production loop -> MCP stdio -> durable widget store; no browser rendering"}
```

CI command (no private credentials; all managed cells must pass):

```sh
PLAYWRIGHT_BROWSERS_PATH=0 npx --yes node@22 ./node_modules/playwright/cli.js test \
  --config=playwright.config.js tests/e2e/chat-widgets-matrix.spec.js --grep-invert @live
```

After integration, the maintainer configures the harnesses and their Cretli MCP
bridge in the isolated e2e environment, then runs the whole matrix (inventory
guard, managed cells and `@live` cells):

```sh
npm run test:e2e:harness
```

Optional explicit models: `CHAT_E2E_<HARNESS>_MODEL` (for example
`CHAT_E2E_CLAUDE_MODEL`). Use an existing supported credential configuration
without copying secrets into this document, command history or test artifacts.
The default e2e server uses isolated `.tmp` home, auth and data directories; it
does not inherit saved Cretli settings. An existing dedicated test server can be
selected with `CHAT_E2E_BASE_URL` together with `CHAT_E2E_DATA_DIR` (its data
directory). Never point these mutating tests at a personal chat server. Live
tests create and delete their own chat, todo and fixture MCP server.

Record each actual outcome, date, revision and CI artifact or sanitized local
report in the table. The leaf remains open until all mandatory cells and the
required repository checks are green. `ui://` exceptions are allowed only for
plugin harnesses, each with a reason and a follow-up todo.
