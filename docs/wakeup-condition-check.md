# Scheduled checks (`condition_check` wake-up kind)

A durable wake-up uses the generic scheduler (`lib/wakeup-scheduler.js`, see
`docs/usage-limit-resume.md`). A time trigger, a named predicate, or both gate
one action: start a fresh todo chat, resume an existing chat, or publish a
notification. Waiting never calls a model. Due actions run on the next tick
(60 s), including after a server restart within their expiry window.

Code: `lib/wakeup-condition-check.js` (kind),
`lib/wakeup-condition-predicates.js` (registry),
`lib/wakeup-condition-check-service.js` (create/list/cancel/run-now),
`lib/wakeup-condition-check-notices.js` and
`lib/notifications/condition-check-producer.ts` (notifications),
`lib/condition-check-settings.js` (settings),
`lib/mcp/builtin/check-tools.js` (MCP).

## Row shape

Stored flat in `data/wakeups.json` with `kind: "condition_check"`: `title`,
optional `trigger: { at: ISO }`, optional `predicate: { id, params }`,
`action: { type, todoId?, chatId?, brief, workspaceFolder }`, `createdAt`,
`createdByChatId`, `expiresAt`, `startedChatId`, and the common envelope
(`state`, `reason`, `attempts`, ...). At least one trigger is required.
`subjectType` is `todo`, `chat`, or `workspace` according to the action.
Briefs are limited to 1500 characters and required for resume/notify.

## Behaviour

- `at` must be ISO 8601 with an offset or `Z`, between now minus one minute
  and 90 days ahead. Example: `2026-12-05T09:00:00+01:00`.
- Before `at`, `prepare` returns `notYet` without evaluating a predicate;
  `decide` defers with `not_due`. A defer consumes neither an attempt nor
  `maxPerTick`. Without a predicate, reaching `at` is sufficient.
- At-only expiry is `at + graceMs` (default 24 hours, clamped to 1 minute..7
  days). With a predicate, expiry is `at + expiresInMs`, or creation time plus
  `expiresInMs` when no `at` exists (default 14 days, 1 minute..90 days).
- Expiry settles as `expired`. Unknown predicates block; predicate failures
  defer. Predicate progress is read-only, cached in memory, and empty after
  restart until the next evaluation. Disabled settings skip all actions.
- `start_todo_chat` is the default and requires a todo. It creates a fresh
  chat with `forceNew: true`, persists `startedChatId`, then sends the brief
  plus the todo preamble. Refunded attempts reuse that chat.
- `resume_chat` requires an existing, unarchived chat in the same workspace,
  without a todo. Known idle liveness proceeds. A chat without an in-memory room
  (`state_missing`, e.g. unused since a server restart) proceeds when the durable
  run registry has no live run for it (`createChatArchiveIdleProbe`, rows older
  than an hour are ghosts). Busy or otherwise unknown liveness defers with `chat_busy`. The target chat's harness/model lockout defers with
  `harness_locked`. Missing/archived chats block. The agent run receives
  `[SCHEDULED] ` plus the brief, displays the brief, and has system/wakeup origin.
- `notify` requires no todo or model. It publishes a durable notification;
  only `created:true` sends a best-effort web push. Publication exceptions
  refund the attempt. Crash recovery republishes with the same fingerprint,
  deduplicating the notification and push. No extra resumed notification is sent.
- Chat actions have **at-most-once** accepted execution. Crash recovery accepts
  an accepted request or known busy run as proof. Otherwise it blocks with
  `start_uncertain`; it never replays an uncertain start. For `resume_chat`, a
  busy user turn after a crash can count as proof even if the scheduled brief
  was lost. This deliberate trade-off prevents duplicates.
- Request id: `condcheck:<id>:<attempt>`, with `:r<n>` after refunds so a
  definitive refusal can be retried without deduping into that refused request.
  Busy/adapter/runtime/slot refusals refund; missing or archived targets block.

## Capacity and workspace scope

Creation admits at most 25 active checks per workspace (`too_many_checks`,
409), and 100 globally (`wakeups_full`, 409). Limits count armed and resuming
rows synchronously after asynchronous validation. Store pruning removes old
terminal rows, then terminal known-kind rows and oldest usage-limit pauses.
It never removes armed/resuming condition checks or unknown kinds. Protected
checks and unknown kinds may therefore take the file above the 200-row cap.

MCP list/cancel are scoped to the calling workspace; cancelling a foreign
check returns `not_found`. The human UI's generic REST cancel route is global
and deliberately has no workspace filter.

## Archived chats

A wake-up cannot reach an archived chat. Automatic sweeps skip every chat with an
`armed`/`resuming` wake-up (`pendingWakeupChatIds` in `createChatArchivable`). A
manual archive asks first and leaves the wake-up armed, so restoring the chat is
enough to make it run; MCP `chat_archive` adds a warning to its answer.

## Predicate registry

Closed registry in `lib/wakeup-condition-predicates.js`; a stored row only
names a predicate id plus plain-JSON params, never code.

| id | params | holds when |
| --- | --- | --- |
| `delegations_finished_since` | `transport`, optional `assignment`, `sinceMs`, `minCount` (1..1000) | at least `minCount` delegation records of that transport have `finishedAt` after `sinceMs` |

Predicates read delegation records only (no usage-journal scans per tick).

### Adding a predicate

1. Add an entry to `CONDITION_PREDICATES` with `description`,
   `validate(params) -> { ok, value } | { ok: false, error }` and
   `evaluate(params, deps) -> { met, current, target }`. It must be pure,
   read-only and cheap (one bounded pass per tick); a throw is treated as
   `defer`.
2. Take new data sources through `deps` (wired in
   `lib/delegation-runtime-boot.js`), never by importing stores directly.
3. Add tests next to `tests/wakeup-condition-check.test.js` (met, unmet,
   invalid params) and mention the predicate in the table above.

## Settings

`conditionCheck` block in `data/config.json`, edited through
`PATCH /api/wakeups/kinds/condition_check/settings`: `enabled` (default `true`;
`false` suppresses evaluation, all three actions and notifications), `maxPerTick`
(1..5, default 2), optional `harness` / `model` for the started chat (empty =
workspace default; a locked-out harness defers the check).

## REST

All routes reject widget and MCP-integration callers with 403.

- `POST /api/wakeups/condition-check` - create. Body: `{ todoId?, predicate?:
  { id, params }, at?, graceMs?, action?: { type, chatId? }, brief?, title?,
  expiresInMs?, workspaceFolder?, createdByChatId? }`. Returns
  201 with the item; 400 with a `code` (`unknown_predicate`, `invalid_params`,
  `brief_too_long`, `todo_not_found`, ...).
- `GET /api/wakeups?kind=condition_check` - list (`details.progress`,
  `details.startedChatId`, `details.expiresAt`).
- `GET /api/wakeups/scheduled[?view=pending]` - checks of all workspaces with chat
  title, archive state and project name, for the Scheduled view.
- `POST /api/wakeups/:id/reschedule` `{ at }` - move an armed timed check; the
  late-delivery window keeps its length.
- `POST /api/wakeups/:id/cancel` - cancel an armed check.
- `POST /api/wakeups/:id/run-now` - evaluate immediately through the scheduler
  (same `prepare` + `decide` + persist-before-call as a tick). Predicate met ->
  the chat starts once and the item is returned. Not met -> 409
  `condition_not_met` with the current `progress`, no state change. Not armed
  -> 409 `not_armed`. Before the time trigger -> 409 `not_due`, without a
  state change. It never bypasses the time or predicate.

Example (placeholder ids):

```json
POST /api/wakeups/condition-check
{
  "todoId": "<todo-id>",
  "title": "Measure usage coverage",
  "predicate": {
    "id": "delegations_finished_since",
    "params": { "transport": "codex", "sinceMs": 1767225600000, "minCount": 20 }
  },
  "brief": "Re-measure usage coverage now that enough delegations finished."
}
```

## MCP

`check_schedule` (create), `check_list`, `check_cancel`. None of them calls a
model. `check_schedule` and `check_cancel` are mutating (blocked in Plan/Ask);
`check_list` is read-only. `check_schedule` accepts `at`, `grace_ms`,
`action` (`start_todo_chat` | `resume_chat` | `notify`), `chat_id`, optional
`todo_id` and `predicate`, `brief`, `title`, and `expires_in_ms`. For
`resume_chat`, omitted `chat_id` defaults to the calling chat. Creator chat
identity is recorded from the tool context.

```json
{
  "at": "2026-12-05T09:00:00+01:00",
  "action": "resume_chat",
  "brief": "Check cron 93 logs from the morning runs."
}
```

Validation codes include `invalid_at`, `at_out_of_range`, `missing_trigger`,
`invalid_todo`, `chat_not_found`, `chat_foreign_workspace`, `chat_archived`,
`invalid_brief`, and `brief_too_long`.

## Notifications

Kind-owned `system` notifications, once per settled state (store dedupes by
fingerprint, so a replay publishes nothing). No extra chat notice is written: started and resumed chats display the brief
as their run message. A notify action has no subject chat.
`armed` and `cancelled` publish nothing. `conditionCheck.enabled=false`
publishes nothing; the notification-centre `system` preferences apply
unchanged.

| State | Severity | Title | Fingerprint |
| --- | --- | --- | --- |
| `resumed` (start_todo_chat) | info | Scheduled check met: started a chat | `condition-check:<id>:resumed` |
| `resumed` (resume_chat) | info | Scheduled wake-up: woke the chat | `condition-check:<id>:resumed` |
| notify action | info | Row title and brief | `condition-check:<id>:notify` |
| `blocked` | warning | Scheduled check blocked | `condition-check:<id>:blocked` |
| `expired` | info | Scheduled check expired without firing | `condition-check:<id>:expired` |

Boot wiring composes the usage-limit and condition-check announcers with
`composeAnnouncers` (`lib/wakeup-announcers.js`); each ignores foreign kinds.

## UI

**More -> Scheduled** (`/scheduled`, `app_front/features/wakeups/scheduledPanel.js`)
lists the checks of every project: nearest first, with change time, cancel, open
chat and restore for an archived chat; finished rows are folded. Chats with a
pending wake-up show a clock and date in the chat list (`scheduledChats.js`,
re-read once a minute).

Settings -> Wake-ups shows a "Scheduled checks" strip above the generic rows
(hidden when there are no checks): title, local due time, action type, predicate progress when present, expiry,
`Run now` and `Cancel`; rows link to the target/started chat or todo. A 409
`condition_not_met` shows progress; `not_due` explains that the time has not
arrived. Recurring schedules and their human approval are outside stage 1.
