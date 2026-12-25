# Tools, keys, statuses

## Tools

| Tool | Use |
|------|-----|
| `todo_create` | `title` and `idempotency_key` are required; add `body`, `parent_id`, `track`/`preset`, `status`. Does not start an agent. A retry with the same key returns the same todo. |
| `todo_show` | One todo (full id or a prefix of 8+ chars). Pages body/plan with `cursor`, children with `children_cursor`; `field` (`body`, `plan`), `fields` or `compact: true` narrow it. Pass a cursor only as copied from `next_cursor`. |
| `todo_list` | Workspace rows with a computed `review` summary; filters `status`, `query`, `review`, `integration`; page with `cursor`. |
| `todo_update` | `todo_id`, `patch`, `expected_updated_at` (all required). |
| `todo_next_ready` | Ready leaves that are not blocked by an unapproved plan or a sequential earlier sibling; `root_id` limits it. |
| `todo_start`, `todo_takeover`, `todo_integration`, `todo_move` | Execution, orchestrator handover, integration evidence, move to another project. Not part of planning; call them only when the task says so. |

## Patch keys

### `todo_update`

- Text: `title`, `body`, `body_append` (server joins it to the current body; do
  not combine with `body`), `plan: { markdown }` (a draft only).
- Status: `status`, `deferred_until` (ISO date), `deferred_reason` (<= 500
  chars), `move_to_later`, `restore_to_tree`.
- Tree: `parent_id` (empty string = root), `sibling_index`, `run_mode`,
  `non_blocking`, `orchestrator_chat_id`, `source_todo_id`.
- Rigor: `track`, `preset`, `planning`, `checking`, `planner`, `reviewer_pair`,
  `watcher_phases`, `execution_mode`, `assignee`, `priority`.
- Attachments: `attachments_add`, `attachments_remove`.

### `todo_create`

Accepts `title`, `idempotency_key`, `body`, `status`, `priority`,
`deferred_until`, `deferred_reason`, `parent_id`, `sibling_index`, `assignee`,
`track`, `preset`, `planning`, `checking`, `planner`, `run_mode`,
`non_blocking`, `execution_mode`, `reviewer_pair`, `orchestrator_chat_id`,
`source_todo_id` and `attachments_add`. It does **not**
accept `plan`, `body_append`, `watcher_phases`, `move_to_later`,
`restore_to_tree` or `attachments_remove`: save the plan draft afterwards with a
separate `todo_update`.

Never write `review`, `plan.approvedAt` or `plan.approvedBy`: they are not
patch keys.

## Statuses

`idea` (draft), `ready`, `doing`, `done`, `deferred`. Normal flow is
`idea -> ready -> doing -> done`. A parent's status is derived from its
children at every depth and is never forced `done`; reopening a child reopens
its ancestors. The executor sets `doing` after approval and marks a leaf `done`
itself only when its acceptance criteria are met and required verification
passes.

`deferred` parks a todo on purpose, with optional `deferred_until` and
`deferred_reason`. `todo_next_ready` and the Watcher never pick it up and
nothing restores it automatically. Restore it with an explicit patch to `idea`
or `ready`; going straight to `doing` or `done` is a `CONFLICT`.
Deferring a container cascades to its open descendants; restoring the container
returns them to `idea`. `todo_list status=deferred` filters parked todos. On a leaf, `move_to_later:
true` moves it under the shared "Na później" root and keeps the old parent in
`source_todo_id`; `restore_to_tree: true` moves it back.

## Compare-and-set

`expected_updated_at` is the `updated_at` of the `todo_show` you just read. A
stale value returns `CONFLICT` and writes nothing. A review write does not
change `updated_at`, but re-read with `todo_show` before every update anyway:
check that the field you meant to change is still yours, and retry
once. A plan longer than the server limit is a `VALIDATION_ERROR` naming
`max_plan_len`; shorten it, do not split it across calls.
