# Recovery

## Infra failure

Signs: `failed`/`cancelled` with an empty report, `adapter_timeout`,
`adapter_incomplete`, `adapter_no_verdict` (no answer, never a FAIL),
first-event timeout, usage or quota limit, one-line thinking dump. The server
may already have retried a transient startup failure itself.

1. Wait until `slot_occupied` is false.
2. `model_pick` with `exclude_model` = the failed id. Add `exclude_harness`
   **only** with concrete evidence that the harness is unavailable,
   rate-limited or over quota.
3. Start the other candidate with a **new** idempotency key (the old key returns
   the failed job), with the new `pick_id` and, for a `failed` job,
   `pick_fallback_from`.

`pick_fallback_from` is an audited link the server accepts only for a `failed`
predecessor on the same leaf, with a different executor and a pick made after the
failure. It refuses it:

- `fallback_not_allowed`: the failure class is unknown, the predecessor was
  itself a fallback, or it ended without a verdict and is not a code review of
  this leaf with no implement/fix since (a plan review or an implement never
  qualifies for that class);
- `fallback_already_used`: the attempt already had its one fallback. Stop.
- Without `leaf_id` on both jobs the link is rejected (`invalid_fallback`; an
  orchestrator chat gets `automatic_pick_rejected`).

When the link does not qualify (no `leaf_id`, unknown class, no-verdict outside a
code review): omit `pick_fallback_from` and start the replacement as an ordinary
start with a fresh `pick_id` and a new idempotency key. Say in the report that
the retry is not linked. It still is the single infra retry.

**One** infra retry per role. Never the same model/harness again. No different
candidate: stop as `BLOCKED` with the provider or quota reason. Do not retry a
`VERDICT: FAIL` or `BLOCKED`, and do not stop sibling reviews.

## Reviewer without a verdict

A child that ended without a report is infra/no-verdict, never PASS. After
`reviewer_timeout` start a **new** review round (or ask for human acceptance);
never combine a PASS from the timed-out round with one from the replacement.

## Run limit

After `interrupt_code=run_deadline_exceeded`, wait for the slot, pass the partial
work to a different executor and do not retry the same model on that slice. Give
long work a checkpoint and check progress there; cancel before the hard limit
when there is none.

## Interrupted

Only `interrupt_code=server_restart` may be continued, at most **once** per
record, with a new idempotency key. Every other code, and an empty legacy code,
is stop-only for that record (`interrupted_no_retry`,
`interrupted_retry_exhausted`): report it.
Partial changes still get `delegation_verify`.

## Cancel

`delegation_cancel` requests a stop; wait until terminal and `slot_occupied` is
false. Trees and unconfirmed stops: [parallelism](parallelism.md).

## Handoff (parent model switch)

When this chat moves to another harness, put these in the first parent message:
mode, round, last implementer, last reviewer, material revision, open findings
(one line), whether a fix is in flight, full job UUIDs, stop reason, next role.
The new parent reads `workflow_show` and `delegation_list` first and does not
start a second implement/fix.
