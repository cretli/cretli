# Parallelism, queue and limits

## Default: one at a time

Run sequentially. Todo trees run their children in `sibling_index` order unless
the parent todo is explicitly `run_mode: parallel`.

Parallel **implement/fix** needs all of:

1. the user or the todo tree allows it (`run_mode: parallel` for todo work), and
   your prompt or cycle policy does not require one job at a time;
2. every job has a `leaf_id` whose body has a `## Leaf scope`, and the scopes are
   **disjoint**. A missing or unknown scope, the same leaf, or an overlapping path
   counts as a collision;
3. the server width allows it (`parallel_implement_fanout`, default 2).

Implement/fix never runs beside a review of the same parent. Do not edit the
workspace while a review runs.

## Queued is not refused

A start that only waits for your own parent's slot is accepted and parked:
`queued: true` with `queueConflict.code`:

| `queueConflict.code` | Waiting for |
|----------------------|-------------|
| `active_delegation_exists` | your running job (colliding or unknown scope, or review/implement mix), or an older queued job |
| `review_fanout_full` | a review slot |
| `parallel_implement_fanout_full` | an implement/fix slot |

The server starts queued jobs oldest-first when the slot frees. Keep the
returned id in your `delegation_wait` list. **Never start a duplicate**, neither
with a new key nor with another model. Replaying the same key returns the parked
job. A queued job starts without seeing later verdicts, so do not queue a role
that depends on the result of a running job (review behind implement, fix behind
review). Cancel a parked job you no longer want.

## Hard refusals (nothing was parked)

| Code | Meaning | Do |
|------|---------|----|
| `queue_full` | your queue is at its limit | wait for a job to finish, then start; no retry loop |
| `workspace_busy` | another parent writes in the same execution folder | wait, or ask the user; never edit around it |
| `global_limit` | server-wide job limit | wait |
| `tree_slot_limit` | the delegation tree is at its slot limit | wait for a job of the tree |
| `nested_delegation_denied` | depth or grant does not allow a child to delegate | report to the parent |
| `tree_budget_exceeded` / `workflow_budget_exhausted` | measured spend reached a budget | stop and report |

These do not queue: nothing will start later by itself.

## `slot_occupied` after `completed`

`completed` with `slot_occupied=true` (`run_stopping`) still holds the slot and
the workspace. Keep waiting; do not start the next implement/fix or edit files.
A `cancel_unconfirmed` slot is released only with `delegation_stop_ok`
(`confirmation: true`) after the run is confirmed dead; ask the user when you
cannot confirm that.

## Delegation trees

By default delegation is one level deep. A child may delegate only with
`allow_child_delegations`, within depth, slot and budget limits, and it can
grant only what it holds. `delegation_tree` shows the tree and its counters;
`delegation_cancel` with `tree: true` cancels a subtree. `cancelling` means stop
was requested, not that the run ended. A child never cancels an ancestor or a
sibling branch.
