# Reviews

## Start rules

- `assignment=review`, explicit `review_subject`, a certified read-only harness.
  Give the reviewer the acceptance criteria, the implementation report and the
  host verify evidence, never the implementer summary alone.
- The reviewer does not edit files or change todo status. `EROFS`, permission
  denied or a review-guard denial is an **infrastructure** observation, not a
  FAIL: never ask the reviewer to work around the sandbox.
- A review never grants plan approval.

## Plan review and code review

They are separate records with separate policies. A plan review never makes
`code` `passed`.

- Plan review: the reviewed object is the plan text. Cooperation sessions use
  `reviewer_session` with `plan_reviewer_session_id` / `_slot` / `_phase`. A
  PASS still leaves the gate to the human.
- Code review: the server chooses `audit` (first review of a leaf) or `closure`
  (later ones) from workflow state. The number of closure rounds is capped by
  the server; do not work around a refusal.

## Independence

A code review must not run on the same base model and harness as the leaf's
implementer or as your own orchestrator chat (`review_not_independent`). Effort
variants are the same model. Pass the implementer in `exclude_model(s)`.

The same reviewer is refused on unchanged material of the same leaf and subject
(`review_recheck_no_material_change`). After a FAIL only a fix changes that:
never shop for another verdict on unchanged material. Using another reviewer is
for the other cases only, for example the second required review of a
`sensitive` leaf or a replacement for a job that produced no verdict.
`allow_recheck=true` is an audited override for a user request. A timed-out review is not a previous review.

## Reviewer policy and pairs

Settings → Delegations → Review holds one policy per subject: `selection`
(`auto` or `fixed_pair`) and `session` (`fresh`, `leaf`, `orchestrator`). The
server enforces it on every review start; the orchestration prompt shows the
effective policy. A todo's `reviewer_pair` field beats the workspace for that
todo.

For a fixed pair (or an opt-in pool given in the prompt):

1. `model_pick({ role: "review", review_subject, count: 2 })`, with
   `prefer_models` when the prompt lists the members.
2. One review delegation per pick in the same round. Both must PASS, any FAIL
   fails the round, and the round counts once against the cap.
3. Never pass a resume argument or start extra reviewers: the server re-enters
   sessions itself. A reviewer outside the pair is not rejected but starts fresh
   (`reuse_not_pool_member`) and does not change the pair.
4. Hard excludes win: a removed member is replaced by the normal pick
   (`rotation.pool.degraded=true`, use `picks[1]`). On infra/quota failure of one
   member call `model_pick` again **without** `prefer_models`, excluding the
   failed member, the surviving member and the implementer, `count=1`, within
   the single retry. Never block on the pool.

`pair_duplicate_reviewer` or `pair_unsatisfiable` warnings mean the pair cannot
give two distinct reviewers: tell the user.

A `sensitive` todo requires two independent code reviews per leaf, both PASS,
and a final root code review.

## Fanout

`model_pick({ role: "review", review_subject: "code", count: 2, diverse: true })`
(`"plan"` when a plan is reviewed), then one
`delegation_start` per pick with its own `idempotency_key` and `pick_id`. With
`diverse` there is one pick per harness, so `picks` may be shorter than `count`.

Width is two review jobs per parent (Settings `review_fanout` 1 or 2); a further
start is queued. Aggregate conservatively: BLOCKED wins, then FAIL, then
conflict; PASS only when every review is PASS. Stop jobs one at a time and do
not infra-retry or cancel a sibling.

## Test traits

Review candidates carry `traits`: `review_can_run_tests` and
`known_failure_modes`. When the reviewer cannot run tests
(`review_requires_verify`), you run `delegation_verify` for that job.

After an implementer PASS, reproduce one or two claims (a test or a minimal
reproduction). A child PASS without evidence is `unspecified`.

## Availability and settings

`review_availability` (diagnostic only):

- `fixed_pair_unavailable` / `fixed_pair_member_replaced`: a member cannot be
  picked; `replaced` is not a block. A todo pair is changed on the todo.
- `no_independent_reviewer`: only authors are left; the user must enable another
  model.
- `diverse_harness_shortfall`: `diverse` needs one harness per reviewer;
  `count=1` works.

Only when the user explicitly asks to change review settings: read
`deleg_settings`, then `deleg_settings_set` with `expected_revision`. On
`CONFLICT` read again. It is refused in Plan mode, Watcher cycles and delegation
children. Never enable Browser access to Cretli's own origin; only the user can.
