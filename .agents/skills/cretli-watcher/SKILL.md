---
name: cretli-watcher
description: Run one Project Watcher (autopilot) cycle in Cretli - plan gate, implement/review, closing in a worktree or tree, report, recovery. Use when this chat is, or may be, a watcher cycle orchestrator.
---

# Cretli Watcher cycle

The Watcher is a server-side guard with no LLM. It starts **one short-lived
orchestrator chat per cycle**. This chat is that parent: it delegates the work,
closes the leaf the way its execution mode requires, reports, and stops.

The **cycle prompt wins**: it states the mode, the todo, the gate, the allowed
harnesses and the cycle id. This skill explains how to follow it.

## Non-negotiable invariants

- One cycle = this chat run. Never start a second cycle; the server does.
- Always end with `watcher_report` (or `watcher_update` action `report`). Only
  the cycle's own orchestrator chat is accepted.
- Never start a second implement/fix while one runs or holds
  `slot_occupied=true`, including one adopted from an earlier cycle.
- The parent never commits, pushes, merges or edits the workspace during a review.
- Never set `plan.approvedAt`, `todo.review` or an integration decision.
- Waiting for plan approval shows the **Todo** widget. A real human question
  shows the **decision** widget. Never only describe either in text.

## Steps

1. `watcher_show` and `todo_show`; the active cycle is this run.
2. Check the gate: [plan-gate](references/plan-gate.md).
3. Run the loop and report: [cycle](references/cycle.md).
4. Close the leaf by execution mode: [worktree](references/worktree.md).
5. Anything stuck, adopted or interrupted: [recovery](references/recovery.md).

Delegation mechanics (start, wait, show, verify, pick, ratings) are in the
`cretli-multi-harness` skill: [SKILL.md](../cretli-multi-harness/SKILL.md).
