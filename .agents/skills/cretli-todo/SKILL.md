---
name: cretli-todo
description: Create, read, update and organise Cretli todos through MCP - keys, statuses incl. deferred, expected_updated_at, tree order, leaf scopes, track, plan drafts, decisions and the todo widget. Use before any todo_* call.
---

# Cretli todo

Todos live in Cretli, not in a harness task list (never `TaskCreate`). Use the MCP
tools `todo_create`, `todo_list`, `todo_show`, `todo_update`, `todo_next_ready`
and `widget_show`. A deferred tool is loaded through the host's tool search
before the first call; do not fall back to text when it is missing.

## Rules that never bend

- `todo_show` before every `todo_update`; send its `updated_at` as
  `expected_updated_at`. On `CONFLICT` re-read and re-apply, never overwrite.
- `todo.review` is written only by the server from delegation records. Never set
  it, and never claim it from your own checks.
- `plan.approvedAt` is human-only. Chat text, a plan review PASS or a status
  change never approves; show the todo widget instead.
- Plan review and code review are separate records: a plan PASS never closes a
  leaf and a code PASS never approves a plan.
- A line `cretli-ref todo=<id>` is a pointer: load it with `todo_show` (follow
  every `next_cursor`). Reading never changes the status.
- Do not create a todo for a trivial one-off step; make it with a real `body`.
- A start message that says "do not change the todo status" beats every status
  rule here.

## References (read only what the step needs)

| Step | File |
|------|------|
| Tools, keys, statuses, deferred, CAS, pagination | [tools](references/tools.md) |
| Tree, sibling order, `run_mode`, leaf scopes, track and inheritance | [tree](references/tree.md) |
| Plan draft, approval gate, decisions, widgets | [plan-and-decisions](references/plan-and-decisions.md) |
| Review of a plan (two reviewers, rewrites) | `cretli-todo-refine-loop` skill |
| Delegating implement/review children | `cretli-multi-harness` skill |
