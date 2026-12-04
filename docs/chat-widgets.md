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
| `settings` | `section` (an embeddable Settings section, see [Settings](#settings)), optional `tab` of that section |
| `archive` | optional `chat_id` (defaults to the calling chat), optional `reason` (max 300 chars), optional `auto_archive` (boolean) |
| `mcp-app` | `resource_uri` |
| `consent` | `kind`: `port_expose`, `browser_nav`, `device_run` or `widget_trust`; `consent_id`. Server-only: `widget_show` refuses it (`VALIDATION_ERROR`) and the store creates it only with `createdBy: 'server'` |

Unknown keys and values outside these enums are rejected with `invalid_widget_props`.

The initial instance store is `data/chat-widgets.json`. `lib/chat-widgets/store.js` replaces it atomically with a same-directory temporary file, file fsync, rename, and directory fsync. The file is private to the server data directory and rejects symlinks or oversized/corrupt content.

## History: markers and `meta/chatWidget`

There are two ways a widget gets into the chat history:

- **`widget_show` keeps the marker.** `appendChatHistoryEvents` (`lib/persist/chat-history-service.js`) needs the harness cursor session and server producer identity of the run; an MCP tool handler is outside the harness room's append/retry lifecycle. So `widget_show` returns a `cretli-widget id=<id>` marker in its tool result, and the chat history tool block renders it into `<cr-chat-widget>`. Replay uses the persisted tool result, so the marker recreates the view after reload without a second write.
- **Server-initiated widgets use a `meta/chatWidget` record.** A widget the server creates while a blocking tool call still waits for the human (`consent`; later `secret_request`) has no tool result yet. The server appends its own record `{ kind: 'meta', variant: 'chatWidget', payload: JSON.stringify({ widgetId }) }` through `appendChatHistoryEvents(chatId, '', items, callOptions)` with no producer override: the SQLite backend uses its default server producer, the current chat epoch and a reserved clientSeq, the same server write path as `voice_reply`, delegation mailbox and related-chat cards. The record is broadcast with `broadcastChatHistoryUpdate`, so the card shows up in the stream immediately (`app_front/features/chat/sdkEventReplayGuard.js` lists `chatWidget` as server-authored meta; `historyApply.js` renders it). The writer is `lib/chat-widgets/history.js`: an error carrying `details.retryToken` (`history_commit_unknown`, a resumable `history_batch_incomplete`, `history_committed_readback_failed`) is re-driven with the same `callOptions.retryToken` up to 2 times, never as a new append, so no duplicate record; a non-resumable error only logs a warning and the consent keeps working.

The client renders at most one `<cr-chat-widget>` per widget id: a `meta/chatWidget` record whose widget already has a host in the view (an earlier replay or a marker) adds nothing.

Markers are replaced in the rendered markdown by `app_front/features/chat/widgets/widgetMarkers.js`. A marker line is a block: when it shares a paragraph with other lines (markdown `breaks: true` renders "text\nmarker" as one `<p>`), the paragraph is split around the widget and the surrounding text is kept. Markers inside code, and markers wrapped in inline formatting (for example `**…**` spanning the marker line), are left as text, because a block widget there would end up nested in the paragraph.

`cretli-ref todo=<id>` is presentation-only: it renders a Todo widget reference and never creates a server instance.

## Todo widget

The `todo` type is rendered by `app_front/features/chat/widgets/todo/` (`cr-todo-widget`), plugged into `cr-chat-widget`'s type dispatch. A `cretli-ref todo=<id>` line in an assistant message renders as a single `card`, so it works without a tool call, also for external clients and harnesses without the bridge.

- `card`: title, status, priority, the read-only review badge (`review` is server-written), plan state (`none`, `draft`, `approved`): an own approved plan is `approved`, an own unapproved plan is `draft` even under an approved ancestor (with a "parent plan approved" hint and the Approve button, like the Todo panel banner), and a todo without its own plan under an approved ancestor is `approved` (inherited), direct children progress `done/total` and the update time.
- `list`: compact cards, one per id. Several ids in `card` mode render as a list too.
- `tree`: each id as a root with its subtree in `siblingIndex` order; the root starts expanded, deeper nodes expand on demand.
- A deleted, unknown or foreign todo renders a "not found" card instead of an error.

Data comes from `GET /api/chat-widgets/todo-resolve` (authenticated human UI only; MCP and embedded widget callers are refused with 403). The server resolves referenced todos against the chat's own workspace (`chatId`) first — never the workspace open in the header — and returns each card with its ancestor chain and subtree slimmed for the widget (full plan text still loads on demand from `GET /api/todos/:id` with explicit workspace scope). When a todo lives in another registered workspace, the browser's **Settings → Chat → Chat widgets → Widgets from other projects** preference controls the behavior: `allow` (default, shows the card immediately with a project badge), `ask` (renders a locked card with a "Show from `<project>`" button), or `block` (chat workspace only). `widget_show` plain-text fallbacks remain strictly scoped to the calling chat's workspace so agents never read other projects. All widgets on the page share one refresh coordinator (`todoWidgetRefresh.js`): the `cretli:todo-changed` window event and settled same-tab writes under `/api/todos` are coalesced into one cache invalidation and one shared re-read per burst. There is no polling. A failed refresh keeps the last data and shows a small note.

Actions are human clicks on the same Todo REST endpoints the Todo panel uses. The widget is the flow's remote control, not only a status display:

- **Stage bar** (full card and tree root): Todo → Plan → Plan review (only on the `sensitive` track) → Approval → Execution `x/y` → Integration. It is computed by the pure model (`resolveTodoWidgetFlow` / `buildTodoWidgetStages` in `todoWidgetModel.js`) from the plan, `review.plan.state`, children progress and the integration state.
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
| `app` | `widgets/app/` (`cr-app-widget`) | `<name> (<id>) — <status>, ports: <port> listening, health ok, <local link>` | `appsChanged` / `portExposuresChanged` frames (`cretli:apps-changed`) |
| `decision` | `widgets/decision/` (`cr-decision-widget`) | `Decision "<title>" — pending; options: …; recommended: <id>` or `— decided: <id>` | `decisionsChanged` frame (`cr-decisions-changed`) |
| `usage` | `widgets/usage/` (`cr-usage-widget`) | `Usage 7d: …`, `Today: …`, one `Limit …` line per plan window, `Locked: …` | no frame exists for usage totals: read when shown and on the Refresh click, no polling |
| `settings` | `widgets/settings/` (`cr-settings-widget-section`) | `Settings > Network (tab status); Windows helper: ready; findings: …; exposures: 4173 active` | per section; Network re-reads on `appsChanged` / `portExposuresChanged` (`cretli:apps-changed`) |
| `archive` | `widgets/archive/` (`cr-archive-widget`) | `Archive chat "<title>" — active: <reason>` | `cretli:chats-changed` + own actions (Archive now, Check completion, Postpone, Restore) |

### App

Props `{ app_id, view? }`. `view: 'status'` (default) shows one app of the chat workspace's `.cretli/apps.json`: state (the Apps panel labels), declared ports with listener, bind address and health probe, and the local link (`http://127.0.0.1:<port>`) of a listening port. The widget reads `GET /api/apps/status?chatId=<chat>`: the server resolves the chat's own workspace, never the one open in the header. Start, Stop and Restart are human clicks on `POST /api/apps/:id/start|stop|restart?chatId=<chat>`, the same routes (and `lib/apps/service.js` methods) as the Apps panel, so there is no consent card. An app started outside Cretli (`start.external`) is observed only: no buttons. `widget_show` only calls the apps status read; it never starts, stops or restarts an app (`tests/chat-widget-app.test.js`). `view: 'embed'` (app content in an iframe) is a later stage: the registry accepts it, but `widget_show` refuses it and a stored embed instance renders the status view with a note.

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

### Settings

Props `{ section, tab? }`. The card embeds one Settings section, so the human finishes a settings step (reinstall the Windows network helper, close an exposure, change the exposure policy) without leaving the chat. Embeddable sections are listed in `SETTINGS_WIDGET_SECTIONS` (`lib/chat-widgets/types/settings.js`); an unknown section or tab is refused by the registry and by `widget_show` (`VALIDATION_ERROR` naming the available ones) before an instance is stored.

| section | tabs | front module |
| --- | --- | --- |
| `connection-network` | `status` (default), `exposures`, `diagnostics`, `policy` | `mountNetworkSettingsEmbed` in `app_front/features/settings/networkSettings.js` |
| `watcher` | `status` (default) | `mountWatcherSettingsEmbed` in `app_front/features/watcher/watcherChatEmbed.js` |

- **Same code as the Settings page.** The card mounts the section's own module, with the same REST routes, session and CSRF; the install flow keeps its confirm dialog, the UAC warning and the remote-UI warning. Data, the policy draft and the install progress are shared with the Settings page; each card keeps its own tab (in memory, never the page's remembered tab), its own Save button on the policy tab and its own confirm dialog. "Open in Settings" goes to the same section.
- **Light DOM.** Settings sections are styled by the global stylesheet, which the card's shadow root would isolate. `cr-chat-widget` therefore renders the header (section name, "Open in Settings") in its shadow root and the section into a light-DOM child slotted as `light` (`lightRenderers` in `cr-chat-widget.js`); the light part follows the card's interactive state (`inert` when the instance is not live).
- **Watcher: the chat's own workspace.** The `watcher` card is the Todo tab's Watcher bar (mode select, status line, pause/resume, orchestrator chat links, "Why?" decision log), but every instance is self-contained and sends `chatId` with each request (`GET`/`PATCH /api/workspace-watcher`, `POST /api/workspace-watcher/pause|resume`), so the workspace-scope middleware resolves the workspace stored on that chat, never the header's. It refreshes on the `watcherChanged` live signal. The full Workspace Watcher settings (policy, Scout, actions) stay on the Settings page ("Open in Settings").
- **Showing never changes a setting.** For `watcher`, `widget_show` reads the calling chat workspace's Watcher view (mode, pause, stop reason, live cycles, ready count) for its fallback line. For `connection-network` it reads the cached network report (`stale: true`, no forced collection) and the exposure list for its fallback line; a failed read only degrades that line.
- **Adding a section**: add it to `SETTINGS_WIDGET_SECTIONS` (tabs, label key), give its module a `mount(root, { tab, chatId }) => unmount` that does not collide with the Settings page root, and register the loader in `SECTION_MOUNTS` (`app_front/features/chat/widgets/settings/cr-settings-widget-section.js`); `tests/chat-widget-settings.test.js` checks that both lists agree.

## Consent widget

One `consent` type replaces the three cards that used to be docked above the send bar (`cr-expose-consent`, `cr-browser-consent`, `cr-device-run-consent`). The consent registries stay the source of truth (`lib/port-exposure/expose-consent.js`, `lib/browser/navigation-consent.js`, `lib/devices/run-consent.js`); each exposes `get(id)` and `observe(fn)`, and `lib/chat-widgets/types/consent.js` (the consent widget bridge, attached in `lib/port-exposure/runtime.js`, `lib/browser/routes.js` and `lib/devices/runs.js`) reacts to them:

- **create**: a server-only instance with props `{ kind, consent_id }` (references only, no port, origin or reason in props) and one `meta/chatWidget` record, so the card is in the stream while the tool waits;
- **settle** (answer, timeout, archived chat): `done` (or `expired` on a timeout) with `resolution { decision: once | allow | deny | timeout, summary, decidedAt }`, where `summary` is `port <n>`, the origin, or `<script> — <device>`; one `chatWidgetChanged` frame follows.

Operator prompts (`operator:<clientId>`) and device runs started without a chat never become a chat widget: the Apps panel keeps `cr-expose-consent` for operators, and the global Browser dialog and the Devices panel keep their own frames (`portExposeConsentChanged`, `browserConsentChanged`, `deviceRunConsentChanged`).

`GET /api/chat-widgets/:id` (and the list) adds `consent` to a live instance: the prompt's presentation data read by `consent_id` from its registry (`port`, `reason`, `ttlMs`, `origin`, `deviceLabel`, `scriptPath`, `hash`, `expiresAt`), only after checking that the prompt belongs to the same `chatId` as the instance; another chat's prompt returns `consent: null` with `consentError: 'forbidden_chat'` and never settles the instance. A live instance whose prompt is gone (the registries are in memory, so after a server restart) is settled as `expired` with decision `unavailable`.

The renderer is `app_front/features/chat/widgets/consent/` (`cr-consent-widget`). Its buttons come from the shared decision options component (see [Decision](#decision)) and are human clicks on the existing routes with the UI session and CSRF: `POST /api/port-exposures/consent/:id` (`once | deny`), `POST /api/browser/consent/:id` (`once | allow | deny`) and `POST /api/devices/chat-run-consents/:consentId` (`once | deny`), each with `{ chatId, decision }`. A settled instance keeps its place in the history and `cr-chat-widget` shows the recorded `resolution`, compact (one result line) or expanded (the inert card with the result line) per the Settings option.

Above the send bar there is only a light shortcut (`cr-pending-actions-bar`): "Pending actions: N" with a button that scrolls to the card, shown while the chat has a live action widget out of view. It reads `GET /api/chat-widgets?chatId=` and tracks the card hosts with an IntersectionObserver; it hides after the answer.

Settings → Chat → **Chat widgets** (browser-local, `localStorage`, `app_front/features/chat/chatSettingsPrefs.js`): `cretli-chat-widget-resolved-style` (`compact` default, or `expanded`) and `cretli-chat-widget-pending-bar` (`'0'` hides the shortcut).

## API and live updates

- `GET /api/chat-widgets?chatId=<id>` lists instances for the chat.
- `GET /api/chat-widgets/:id?chatId=<id>` loads one instance, enforcing chat ownership.
- Both reads pass each instance through the optional `syncItem` hook of `registerChatWidgetRoutes` (wired in `lib/register-app-routes.js`; it settles `decision` instances whose card is settled) and then through the consent bridge (`consent` option, the process-wide bridge by default), which enriches or settles `consent` instances.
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
with its human approval action, and finish a saved-todo response with the returned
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
