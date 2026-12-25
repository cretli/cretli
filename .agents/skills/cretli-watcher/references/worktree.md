# Closing a leaf

The execution mode decides who closes it. Do what the prompt's closing step says.

| Case | Parent does | Server result |
|------|-------------|---------------|
| Normal closing (project folder) | after the required check, `todo_update` status `done` with `expected_updated_at`; report `success` | leaf `done` |
| Individual worktree (the leaf owns it) | **do not** mark `done`; report `success` | records the diff; leaf stays `doing` until integration (below) |
| Tree leaf (shared or parallel tree worktree) | **do not** mark `done`; report `success` (`checking: none`: report `blocked`, see below) | closes the leaf `done` (a parallel leaf is merged into the tree worktree); may record a leaf checkpoint commit; the work waits for root-level integration |

## Who integrates

By default a human confirms or rejects the recorded diff. With
`policy.autoIntegrate` on, the server integrates it itself, only on a verified
code review PASS:

- individual worktree: that leaf's result;
- shared tree worktree: the root, once every leaf is `done` with a verified,
  independent review PASS.

A `checking: none` result has no review PASS, so it waits for a human.

## `checking: none` tree leaf

The server closes a shared or parallel tree leaf only when `todo.review.code` is
`passed`. Without a review it records the cycle as a `cycle_incomplete` failure:
the leaf can be picked again, and a parallel leaf is **not** merged into the tree
worktree. So after verify passes do not report `success`: report `blocked` with
`reason_code: needs_human` (ask the human to close the leaf; show the decision
widget). It is a tree leaf when your execution folder's branch names an ancestor
instead of this leaf, or the tree above it runs `parallel` with per-leaf
worktrees. An individual worktree leaf reports `success` as usual.

## Notes

- A leaf checkpoint is made by the server on the worktree branch. It is not a
  parent commit and not a push.
- Never call `todo_integration`; never apply, merge or commit the worktree.
  With the `integrate` phase on, only the prepare step is allowed.
- `TARGET MERGE` in the prompt: delegate a `fix` that resolves the conflict
  markers by editing (no git), then review. It is not `needs_human`.
- A parent todo is done only after all its descendants. Never mark it yourself to
  close unfinished children.
