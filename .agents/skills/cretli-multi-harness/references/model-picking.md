# Picking a model

Read when a role needs a candidate. The `model_pick` tool description is the
current authority on ranking; this file says how to use the answer. Weights and
tier tables are server configuration and are not repeated here.

## Eligibility

1. `harness_list`: only rows that are **enabled**, **ready** and
   **can_delegate**.
2. `model_list(harness, enabled_only=true)`: only Settings favorites are
   start-eligible. A harness without favorites is unset: no pick from it.
3. Never edit Settings to add a favorite; tell the user.

## `model_pick`

Call `model_pick({ role })` with `role` = `plan|implement|review|fix`, plus:

- `todo_id`/`leaf_id` for todo work (leaf size policy, executor affinity);
- `review_subject` for every review (`plan|code`), otherwise a configured
  reviewer pair is not injected;
- `exclude_model(s)` / `exclude_harness(es)` for hard exclusions;
- `count` and `diverse` for a fanout.

Trust the response: `pick`, `picks`, `candidates`, each with a `reason` and an
`observed` block. `candidates[1]` is the infra fallback. If nothing is returned,
stop that role as BLOCKED with the returned reason unless a documented fallback
role still has a favorite.

**Rotation** is deterministic and server-side: among near-equal candidates it
keeps a model whose last cycle in this chat passed review, otherwise spreads
work across models and harnesses. `rotation: off` restores pure score. Do not
rotate by hand on top of it. Review softly avoids the last implementer and last
reviewer (`history exclude relaxed` in `reason` when that left nobody).

## `pick_id`: one pick, one start

Forward the returned `pickId` as `pick_id` on the matching `delegation_start`,
with an `idempotency_key`. Never re-pick to match an old proposal.

- A pick expires after 30 minutes and belongs to this chat, project, role and
  its proposed executors. Each pick slot starts at most once; a fanout uses one
  slot per pick.
- A todo or Watcher orchestrator chat needs a `pick_id` or `continuation_of`
  (`automatic_start_requires_pick`); `manual_source` does not exempt it.
  `automatic_pick_rejected`: call `model_pick` again.
- Infra replacement of a `failed` job: take a **new** pick made after the
  failure and pass `pick_fallback_from` with a different executor, once per
  attempt (`fallback_requires_new_pick`, `fallback_not_allowed`,
  `fallback_already_used`). The link is not always accepted: see the conditions
  in [recovery](recovery.md).

## Cost and premium restraint

`cost_tier` is a relative heuristic, not a price: do not quote money or call a
model free. Use the lowest-cost eligible favorite that can do the role.

- The top tier (5) is for a demanding task with a concrete limitation of cheaper
  choices, or after a cheaper one failed on **quality**. Not because the role is
  `plan` or `review`, and not as an infra retry.
- A review start with tier 4 or higher needs `pick_reason` or
  `confirm_premium_review`. Tell the user why.
- When the operator enforces the cost policy, `model_pick` may answer
  `cost_ceiling`: every candidate is above the ceiling for that role and
  complexity. Report it and let the human ask for `premium: true` (demanding
  tasks only) or change favorites; never escalate silently. `heavy` marks a
  demanding task, `complexity` overrides the heuristic level.
- A `*flash*` model is never picked for review. Start one only when the user
  asked for that exact model (`confirm_flash_review`).

## Lockouts

Quota, plan limit and recent startup failures drop or penalise a pair
(`lockout_code`, `lockout_reset_at`). `allow_high_infra` and
`allow_low_completion` are explicit exceptions for a user request, not a way to
get an answer. Review and plan picks skip harnesses without a hard read-only
guarantee (`review=certified|uncertified` in `harness_list`);
`CRETLI_DELEGATION_REVIEW_ALLOW_UNCERTIFIED` is a user/ops choice, not a parent
workaround. One infra retry per role: [recovery](recovery.md).

Reviewer independence, pairs, fanout and test traits: [review](review.md).
