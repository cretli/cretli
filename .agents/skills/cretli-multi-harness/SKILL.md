---
name: cretli-multi-harness
description: Orchestrate Cretli children on other harnesses with MCP delegation_start (plan/implement/review/fix loop). Use when a cheap parent must run sub-chats or reviews. Never Cursor Task; the parent never commits or pushes.
---

# Cretli multi-harness loop

The parent (this chat) orchestrates over MCP delegation; children return a report.

Pick a **mode** from the request before the first child:

| Mode | Use when | Children |
|------|----------|----------|
| `named` | the user named a harness and/or model, or a one-shot "verify this plan on X" | one child, then stop |
| `loop` (default) | implement/fix a change with review rounds | plan → implement → review → fix |
| `fanout-review` | parallel opinions, robustness reviews, "N subchats" without implementation | reviews only, the parent synthesises |

## Non-negotiable invariants

- Never call Cursor `Task`. That list is not the Cretli catalog.
- Never commit, push or merge from the parent; never instruct a child to.
- No workspace edits while a **review** runs or still holds `slot_occupied=true`.
- **Sequential by default.** Do not start the next implement/fix until every
  earlier job has `slot_occupied=false`. Parallel only when allowed by
  [parallelism](references/parallelism.md).
- `queued: true` is an accepted start: wait for it, never start a duplicate.
- Pass `review_subject` (`code` or `plan`) explicitly on **every** review start.
- A plan review PASS does not open the plan gate: check `plan_gate` in
  `todo_show` before implementing. Only a human approves a plan.
- `todo.review` is server-written: read it with `todo_show`, never set it.
- A child without a report or without a `VERDICT` is never PASS.
- Never edit Settings or `config.json` to get past a refused start.
- Children start no delegations unless you granted `allow_child_delegations`.

## Named model (skip the loop)

1. Resolve the id with `harness_list` and `model_list` (`enabled_only=true`).
   No `model_pick`, loop, fanout or `workflow_update`.
2. Empty list: stop and ask the user to add the model as a Settings favorite.
3. One `delegation_start` (a one-shot plan audit is `assignment=review`), then
   `delegation_wait` until terminal and `slot_occupied` is false; read the full
   report, `delegation_ack`, rate, summarise and stop.

Orchestrator chats may require a pick (`automatic_start_requires_pick`): see
[model picking](references/model-picking.md).

## Start refused

`MODEL_UNAVAILABLE` or `review_uncertified`: tell the user which favorite,
certified harness or env flag is missing; do not read server source or settings
files, and do not retry a review as `assignment=implement` unless the user
agrees. `queue_full` and other blockers: [parallelism](references/parallelism.md).

**No silent fallback:** ask the user before using your own harness subagents,
saying why the start failed, what fixes it and that Cretli will not see those
runs (no `todo.review`, card, verify or rating). Repeat that in the final report.

## References (read only what the step needs)

| Step | File |
|------|------|
| Start, wait, show, verify, ack, continuation | [delegation-cycle](references/delegation-cycle.md) |
| `model_pick`, `pick_id`, cost tiers, rotation | [model-picking](references/model-picking.md) |
| Roles, verdict → next step, plan gate, workflow, stop rules | [loop-protocol](references/loop-protocol.md) |
| Reviewer policy, independence, pairs, fanout | [review](references/review.md) |
| Queue, leaf scopes, slots, tree limits | [parallelism](references/parallelism.md) |
| Infra failure, retry, interrupted, cancel, handoff | [recovery](references/recovery.md) |
| `delegation_rate` | [ratings](references/ratings.md) |
| Watcher (autopilot) cycle orchestrator | `cretli-watcher` skill ([moved](references/watcher-autopilot.md)) |

## Report contract

Tell every child to write in the **user's language** and end with two lines:

`TASK: audit|implement|review`, then `VERDICT: PASS|FAIL|BLOCKED`.

`TASK: audit` PASS means the audit/plan is complete, not that the product has no
defects. Reviewers using `delegation_reply` set `reply_kind=final_report` and a
matching `verdict`. On `review_verdict_required`, correct it and use a new
`idempotency_key` (two corrections per attempt).
