# Loop protocol

The `loop` and `fanout-review` rounds. Related files:

- start, wait, report, verify, `delegation_ack`:
  [delegation-cycle](delegation-cycle.md);
- `delegation_rate`: [ratings](ratings.md);
- infra retry, interrupted, handoff: [recovery](recovery.md).

## Roles and plan gate

plan → implement → review → fix → review. Pick each executor with
`model_pick` ([model-picking](model-picking.md)). Give every child a bounded
task: acceptance criteria, unresolved finding IDs with evidence, existing
partial work and a focused verification list.

**Plan gate.** A plan review PASS says the plan is good, not that it is
approved. Before implementing, read `plan_gate` in `todo_show` (approval on any
ancestor opens the subtree). Not open: show the human approval action and stop.
Never set `plan.approvedAt`.

## Workflow state

Persist loop state with `workflow_update` so a parent restart does not reset the
round cap; read it with `workflow_show` before starting a leaf and keep existing
rounds, findings, deadlines and budgets. Skip both in `named` mode.

- `role` is this step; `round` is the 1-based implement/fix cycle: start at 1,
  increment before every new implement or fix; a review PASS resets it.
- `material_revision` is a code/artifact id (short `HEAD` plus a dirty-status
  fingerprint), not findings text. Take it before a review and after
  implement/fix.
- After **every** report write `last_verdict` (or `fanout_verdicts`),
  `report_text`, `last_implementer` / `last_reviewer` and `material_revision`
  under an `idempotency_key` unique per review event
  (`mh-workflow-r<n>-review`). Replaying a key with the same parameters is a
  no-op; other parameters are `CONFLICT`.

## Verdict → next step

- **PASS** on plan → check the plan gate, then implement.
- **PASS** on implement or fix → `delegation_verify`; review only when verify
  has no new failures.
- **PASS** on review → confirm `todo_show` `review.code` is `passed` (or
  `manual`), not `stale`/`unknown`/`pending`, then close the leaf. In `loop`
  this stops the loop.
- **FAIL** or **conflict** on review → fix (if rounds remain) with every finding,
  ask for a per-finding FIXED/STILL_OPEN table, then review. Do not ask another
  model to review unchanged material.
- **BLOCKED**, or unspecified after a full read and one infra retry → stop.
- No report, infra failure, `interrupted` → [recovery](recovery.md).

After a finding survives a fix, or two code reviews FAIL, change strategy:
reconcile scope with the approved leaf, find the shared cause and choose a
different executor.

## Stop rules

- Round cap: `max_rounds` defaults to 4 (`workflow_rounds_exhausted`).
  `resume_rounds` grants one more cycle; do not repeatedly lift it or clear a stop
  without new evidence and a concrete changed approach.
- `stop_reason=same_findings`: a second identical FAIL with unchanged material
  since the last FAIL. Do not burn the remaining rounds.
- `deadline_at` (ISO-8601, never extended by the server), the default per-job
  run limit, and token/cost budgets (`workflow_budget_exhausted`, enforced only
  on measured spend) stop work; wait for `slot_occupied=false`.
- Missing eligible model, required unapproved plan, or a check that cannot run:
  report the concrete blocker and leave the todo open. Never implement or review
  silently in the parent instead.

## Rejected findings and lessons

Record a rejected reviewer finding with `workflow_update`
`rejected_findings: [{ key, reason, note }]`; `key` comes from the
`[FINDING KEYS]` table and `reason` is `false_positive` (the finding is wrong),
`wont_fix`, `duplicate` or `out_of_scope_elsewhere`. Real work outside the leaf
gets its own todo, never `false_positive`. Read an implementer's
`LESSONS CHECKED` section, but lessons are hints, not acceptance criteria.

## After the loop

Report files, tests and remaining gaps. The loop is closed only when finished
reports are acknowledged and rated; `workflow_show` returns the per-leaf `loop`
summary. In `fanout-review`, optionally `todo_create` a synthesis plan. The
parent still does not commit or push.
