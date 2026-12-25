# Delegation cycle

One child from start to acknowledged report. Every mode uses this.

## Start

`delegation_start` requires `harness`, `model`, `idempotency_key` and **exactly
one** source:

- `plan_revision`, **or**
- `history_seq` **and** `content_hash`, **or**
- `task_text`

Set `assignment` to `review` or `implement`; `requested_role`
(`plan|implement|fix|review`) names the work role. A delegated plan author is
`assignment=implement` with `requested_role=plan` (the server forces a
read-only profile). Every review also needs `review_subject` (`code|plan|other`);
a job without a subject never makes `code` or `plan` review `passed`. Pass
`leaf_id` for todo work and `pick_id` when the model came from `model_pick`.

**Account selection.** For a new cross-harness delegation where the user
allows balancing accounts, pass `credential_profile_id: "auto"` to prefer the
largest minimum remaining percentage across matching fresh 5-hour and weekly
windows. For a named account use only its confirmed exact profile id, never
auto or a guessed id. Check the returned profile. Omit for pinned sessions,
continuations, same-harness requests or when account switching is not authorized.

**Idempotency key:** stable per role and source, unique per round, for example
`mh-<role>-<short-source>-r<n>`. The same key with the same parameters returns
the existing job (also a failed or cancelled one, so a retry needs a new key).
The same key with other parameters is `idempotency_conflict`.

Read the result: `queued: true` (see [parallelism](parallelism.md)), a
`warning`, `review_uncertified` (surface it to the user) and `session_resume`.

**Continuation and resume.** `continuation_of` records that you keep the model of
a **completed** earlier delegation: same controller, same leaf, same role
(implement and fix count as one), same harness and base model. It is not a chat
resume. Whether the child re-enters an earlier chat is decided by the server from
Settings → Delegations → Sessions and the reviewer policy; a fresh chat with a
recorded reason is normal, so do not work around it. With leaf-scoped
continuation a start without `leaf_id` can be refused
(`leaf_id_required_for_session_reuse`).

## Wait

After starting, loop `delegation_wait({ ids, until: "all" })` while
`status=pending`; do not busy-poll `delegation_show`. `until=any` returns when
the first listed job is terminal **and** `slot_occupied` is false. The default
and maximum `timeout_ms` is 25000; only harnesses the tool allowlists may use up
to 55000.

Terminal statuses are `completed`, `failed`, `cancelled`, `interrupted`. There
is no `finished`. A job is not free while `run_stopping=true` or
`slot_occupied=true`, even when `completed`. While the automatic verify of an
implement/fix is running, the wait stays pending.

`waiting_for_input` (question or permission in the child chat) keeps the slot:
keep waiting, do not retry, until the user answers in the child chat.

Terminal items carry `verdict`, `verify_status`, `findings_by_priority` (may be
null), `interrupt_code` and an advisory `next_step`
(`start_review|start_fix|read_report|none`). Hints never advance the loop.

## Read the report

Read the **full** report of every child with `delegation_show`, following
`next_cursor` until it is empty. This also applies to a PASS from an intermediate
step such as the implementer. `delegation_inbox` rows are short previews that often omit the
ending `VERDICT`; pass `id` for the body. List text uses full UUIDs. Another
project needs `scope=all`.

No `VERDICT` line is `unspecified`; two different ones are `conflict`. Neither
is PASS; a thinking dump, one-liner or empty `completed` body is not PASS either.

Then compare with server state (`delegation_show` status, `todo_show`
`review`). If they disagree, report the mismatch; do not pick one.

## Verify

After every terminal implement or fix, also a failed or interrupted one with
partial changes, call `delegation_verify` on that job before a code review.

- Only `newFailures` (or every failure when `baseline.source` is
  `unavailable`) go to a fix round, with the test output as findings. A leaf is
  never done while `newFailures` exist.
- For `preexistingFailures` create **one** follow-up todo (idempotency key from
  the sorted failing ids) instead of looping.
- A review start on still-failed material is refused
  (`verify_failed_before_review`); `verify_pending` means wait and retry.
  `allow_verify_failed_review` is an explicit override, never a default.
- With `auto_verify_handoff` enabled the server may already have started one fix
  in the implementer session (`verifyHandoff` on the implement record). Do not
  start a duplicate while it runs; a `refused` or `skipped` handoff is yours to
  handle.
- A reviewer with `review_can_run_tests=false` marks the job `verify_required`:
  you **must** call `delegation_verify` on it, and a PASS without passed verify
  is not accepted. Read `verify_result` separately from `VERDICT`; a failed
  verify beats a child PASS.

## Report correction

A `review_verdict_required` rejection means the report was not delivered. A
third invalid report ends the attempt as `adapter_no_verdict`; replaying an
unchanged rejected request returns the same error without using a correction.

## Acknowledge

After reading each terminal report call `delegation_ack({ delegation_id })`
from the parent chat, otherwise the job stays `unverified`. `reason` defaults to
`reviewed`; `accepted` only for an explicit manual acceptance, and from an agent
it never turns the todo review into `manual`. Then rate it
([ratings](ratings.md)).
