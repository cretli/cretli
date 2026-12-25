# Cycle procedure

## Before the first child

- `delegation_start` and `watcher_update` must be in your tool list. If either is
  missing, do not implement yourself: report `blocked`.
- Previous cycle chats in the prompt: load the `[relevance]` ones before redoing
  their work. Resolved human decisions are authoritative; pass the decision id on
  in delegation task text.
- Respect the allowed harnesses, usage limits and phase scope from the prompt. A
  disabled phase is reported as `blocked` with a message starting
  `phase_disabled:<phase>`.

## Which cycle is this

| Prompt says | Do |
|-------------|----|
| `PLAN ONLY` | Save the draft, show the Todo widget, report, stop ([plan-gate](plan-gate.md)) |
| `PLAN RE-REVIEW ONLY` | One plan review round, no plan writes ([plan-gate](plan-gate.md)) |
| implementation loop | Implement, check, close, as below |

## Implementation loop

`model_pick` then `delegation_start` (with `pick_id` and `leaf_id`). Children
get no nested delegations by default. What "checked" means depends on the leaf:

| Leaf | Required before closing |
|------|-------------------------|
| `checking: none` | `delegation_verify` on the implementer with no `newFailures`. No code review. |
| `checking: single` | verify, then an independent code review PASS |
| `sensitive` | two independent code reviews from different models, **both** PASS; when the whole subtree is done, also a final root code review |

The prompt asks for a review of a `checking: none` child leaf when it cannot see
the ancestors, because a stricter parent wins: follow the prompt. A
`checking: none` leaf in a tree worktree closes differently
([worktree](worktree.md)).

Failed review: `watcher_update` action `record_findings`, one fix, review the
changed material. Never report `blocked` right after a fix.

After each child: `workflow_update`, `delegation_rate`, `delegation_ack`.

## Report

`watcher_report` with `outcome` = `success|blocked|failure`, the prompt's
`cycle_id`, `report_id`, `todo_ids` and a one-line message. Replaying the same
`report_id` is a no-op. A foreign chat cannot close the cycle.

- Never end the turn to wait: loop `delegation_wait`. `blocked` is rejected
  (`child_running`) while your implement/fix still runs.
- `blocked` takes `reason_code`: `waits_for_date` (+`reason_date`),
  `needs_human`, `needs_rescope` (+`scope_request`), `env_infra`.
- `needs_human`: send 2-4 `options`, `recommended`, `why`, `question`,
  `blocker_key`, then
  `widget_show { type: "decision", props: { decision_id } }` with the returned
  `decision.id` and put its `cretli-widget id=` line in your reply.
- `success` is a claim the server checks against the todo; an unmet gate closes
  the cycle as `blocked` or `failure`.
