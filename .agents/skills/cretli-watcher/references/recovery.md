# Cycle recovery

## Adopted delegation

`ADOPTED` in the prompt: an earlier cycle left an implement/fix running and it now
belongs to this chat. Do **not** start another one. `delegation_wait` until it is
terminal and the slot is free, read the full report, verify, then continue with
the next step of the prompt. Infra failure rules:
[multi-harness recovery](../../cretli-multi-harness/references/recovery.md).

## Review gate

- `review_missing`: the server refused `done` or closed the cycle `blocked`. Do
  not retry the write; run or wait for a code review of the current material.
- A review-only or fix-first cycle is stated in the prompt: do not re-implement a
  review-only leaf.
- `review_gate_exhausted`: the leaf waits for a human.

## Ownership

- Setting `orchestrator_chat_id` to your own chat takes the todo away from the
  Watcher (`tree_owned_by_live_orchestrator`). `todo_update`/`todo_create` warn
  with `watcher_held_by_orchestrator`. Clear it with an empty string. After
  setting a leaf `ready`, confirm the claim (`doing` plus
  `claimed_by_chat_id`); `watcher_hold` means the Watcher is holding off.
- An orchestration takeover is refused while a cycle is active
  (`takeover_watcher_cycle_active`).

## Stuck `doing`

`watcher_status` shows `doingStates`. Only `recoverable` rows are released, by
the server or `watcher_recover`. `unknown` is never released because it is old;
forcing `release_unknown_todo` needs an operator's explicit confirmation, so show
the decision widget instead of confirming it yourself.

Guardrails (budget, cooldown, backoff, quiet hours, circuit breaker) are
server-side: if the Watcher waits, do not work around it. Inspect with
`watcher_show`, `watcher_status`, or Settings -> Workspace Watcher.
