# Internal operator — runs, briefing, limits (stage 2c)

Decision record: [operator-internal-decision.md](operator-internal-decision.md). This page
describes what the code in `lib/operator/` does today. The internal operator is **off by
default** (`operatorInternal.enabled = false`); the owner switches it on.

## Variant B: the owner thread is a view

The single owner thread (`ensureOperatorChat`, row flag `operatorChat: true`, id in
`operator_meta.internal_operator_chat_id`) only receives host notices (`appendChatNotice`).
Conversation continuity is kept per adapter session, so instead of re-using one session the
**scheduler starts every run in a new hidden chat** (`pickPurpose: operator_run`,
`operatorRunId`, `operatorParentChatId`, `isTemporary`). A run never sees a raw transcript,
only the briefing.

`ensureOperatorChat` is idempotent and safe under concurrency (one in-flight resolution). The id
is reserved durably before the row is created, so a crash between the two steps, or the owner
deleting the thread, converges on the same id on the next call (the thread comes back empty).

## Scheduler (`operator-scheduler.js`)

- One tick = ingest journal events → supervise our running run → start the next run. Ticks run
  every 15 s and ~250 ms after a journal write. Boot (`delegation-runtime-boot.js` →
  `operator-boot.js`) starts the scheduler **only when `enabled` is true at boot**.
- At most one run in the whole Cretli (the single `running` row of `operator_runs`), one
  workspace per run. A batch is ready after `coalesceMs`, or at once for priority 0–1 events.
- Priority: 0 `owner_message`; 1 `watcher_stopped`, `server_restarted`; 2 `review_failed`,
  `needs_rescope`, `needs_human`, `blocked`, `operator_test`; 3 `integration_ready`.
- Executors are limited to `claude` and `sdk` (the harnesses with a hard read-only gate).
  Any other pick ends the run as `failed/no_safe_harness`; no pick is `failed/no_model`. There
  is no fallback to an unsafe harness, and no chat is created.
- The run starts through `startChatRun({ mode: 'plan', origin: { kind: 'system', subtype: 'operator' } })`.
- End: `operator_report` recorded → `done` (events `acked`); `runDeadlineMs` (15 min) →
  `deadline`; chat idle without a report → `missing_report`; per-run token cap → `token_cap`.
  A failed run returns its events once, the next failure parks them. A restart leaves the lease
  to expire; the next process interrupts the run (`recoverInterruptedWork`) with the same
  once-then-park rule.
- After every run the owner thread gets one notice: the report summary, proposal titles, a
  one-line **tool-call summary** (from `operator_audit`, denied calls counted) and the tokens.

## Briefing (`operator-briefing.js`)

At most 24,000 characters. Fixed English prompt (observe and propose, finish with
`operator_report`), then trigger events, workspace state, the last 20 owner messages (for owner
messages), open notes, summaries of the last 3 runs and open proposals. Everything that is not
fixed host text — notes, summaries, proposals, owner text, event summaries and the results of
`chat_history` / `chat_search` / `chat_find` — sits in
`<untrusted source=… id=…>` envelopes: control and bidi characters removed, `<`/`>` escaped (no
tag break-out), attributes restricted to a safe alphabet, 2,000 characters per item, and only
whole envelopes are added until the limit. The refs are stored in `operator_runs.untrusted_refs`.

### Tool results

Results of text-bearing builtin reads (`chat_history`, `chat_search`, `chat_find`, `chat_show`, `todo_list`,
`todo_show`, `todo_next_ready`, `wmem_list`, `lesson_list`, `scout_findings`) returned to an
operator run chat are wrapped on the result path of the builtin catalog
(`wrapOperatorBuiltinResult`, after the gate allowed the call): same escaping and control-character
removal, 8,000-character cap, and the structured copy is dropped so the raw text cannot be read
around the envelope. Other callers and other tools are unchanged.

### Executor selection and failure handling

The picker is called with a hard `excludeHarnesses` list (every known transport except `claude`
and `sdk`); `harnesses` alone only seeds the cold-start catalog and does not filter. An exception
after the run slot was claimed ends the run as `failed/start_failed` and returns its events. A
running row with no chat/deadline is bounded from `started_at`. Turning the operator off at
runtime stops new runs but the live run keeps being supervised until it ends.

## Budgets and circuit breaker (`operator-limits.js`, settings `operatorInternal`)

| Setting | Default |
| --- | --- |
| `runsPerHour` / `runsPerHourPerWorkspace` | 12 / 6 (priority 0–1 skip the hourly limit) |
| `perRunTokens.triage` / `.diagnosis` | 60,000 / 250,000 |
| `dailyTokenBudget` | 1,500,000 |
| `triageOnlyAt` | 0.8 — at 80% every run is triage |
| `reserveFraction` | 0.1 — after 100% only priority 0–1 may use the reserve |
| `circuitBreakerFailures` | 3 |
| `runDeadlineMs` | 900,000 |

**The token numbers are estimates to be confirmed by the owner after a week of real usage.**
`integration_ready` (and `operator_test`) runs are always triage-only.

Tokens come from the usage ledger per run chat. **The ledger lags a run** (seconds to minutes),
so the per-run cap is re-read at every supervision tick, but the daily figure can undercount the
newest run; a burst can therefore overshoot the daily budget by roughly one run.

Circuit breaker: a **persistent** counter (`operator_meta`) of consecutive counted failures
(`deadline`, `missing_report`, `token_cap`, `start_failed`). Not counted: restart
interruptions, `no_safe_harness`, `no_model`, owner cancel, budget skips. A completed run resets
the counter; each run counts once. At the threshold the operator pauses event-triggered runs
(priority 0 owner messages still run) and posts one notice; `clearBreaker` resumes.

## Retention

`operator_events` follow the journal retention; `operator_audit` keeps 30 days / 50,000 rows;
run rows and owner messages are kept; hidden run chats are temporary chats and follow the
regular chat auto-archive/retention. The queue holds at most `maxPending` (200) pending events.

## Owner thread, routes and UI (stage 2d)

All routes live under `/api/operator/internal/` (`lib/routes/operator-internal-routes.js`) and are
**human-only**: a signed-in browser session, and for every mutating call the CSRF token. Agent
sessions, MCP integrations and widget callers get `403 operator_human_only` on every route,
including `GET`. Nothing here is exposed as an agent tool.

| Route | Effect |
| --- | --- |
| `GET /status` | Chip data: `state` (`off`, `paused`, `budget`, `running`, `queued`, `idle`), `queued`, breaker, running run |
| `POST /message` `{ text, source? }` | Stores an owner message (≤ 4000 chars), shows it in the thread, records an `owner_message` event (priority 0). `409 operator_disabled` while the operator is off. `source: voice` is reserved for stage 6 |
| `POST /pause`, `POST /resume` | Owner pause: event-triggered runs wait (`skipped: owner_paused`), owner messages still run. Resume also clears the circuit breaker |
| `POST /test-event` `{ workspaceFolder }` | Synthetic `operator_test` event only (the kind is not an input). Needs an enabled operator, a loopback peer and a workspace of the registry; at most 10 per rolling hour (`429 test_event_rate_limited`). The run it triggers counts toward the hourly run limit and the daily token budget |
| `GET /grants` | Grants G1–G4 (state, granted/revoked by and when, last use), the never list and the last 50 grant audit rows (`?grant=G1` filters) |
| `POST /grants/:id` `{ granted, reason? }` | Grant or revoke one grant as the owner (audited). `400` for an unknown grant id |

### Pinned thread

* Archiving the thread through the API answers `409 operator_chat_pinned` (guard in
  `chat-archive-guard.js` plus an early check in `PATCH /api/chats/:id`); auto-archive skips it.
* `chat_archive` / `chat_delete` on it from an agent are refused (`operator_chat_pinned`), and
  `DELETE /api/chats/:id` refuses agent sessions, MCP clients and widgets for it. The owner may
  still delete it; it comes back empty under the same id (stage 2c).
* Deleting a **run** chat while its run is live ends the run as `interrupted/chat_deleted`: its
  events return once (then park), the slot is freed and the circuit breaker is not touched. The
  scheduler does the same when it finds the run chat missing.

### UI (`app_front/features/chat/operatorChat.js`)

The thread is pinned above the Workspace section with an “Operator” badge and the state chip,
is hidden from the regular chat lists and has no archive/delete control (sidebar, toolbar,
mobile action bar). The composer sends through `POST /message` and never starts an agent run.
Texts are in `operatorChat.*` (pl/en).

## Grants and act calls (stage 3, `operator-grants.js`)

By default the operator only observes and proposes. A server-executed change goes through
the single operator-only tool `operator_act { action, params }`; each action maps to exactly
one grant. The grant table and the never list live in `lib/operator/operator-grants.js`;
`defineOperatorActTable` validates the table at load (unknown grant, never-list action or
never-list tool → the module refuses to load).

| Grant | Actions | Implementation |
| --- | --- | --- |
| G1 todo structure | `todo_reserve`, `todo_release`, `todo_defer`, `scope_accept`, `plan_review_start`, `executor_message` | external operator tools of the same name (`executor_message` = `operator_chat_send` with `deliver: queue`); `todo_defer` is a CAS `updateTodo` |
| G2 local integration | `integrate_tree` | `operator_integrate_tree`; confirming stays a human `integration` card |
| G3 supervised restart | `restart_request` | `operator_restart` with `mode: drain` forced, after `operator-restart-guard.js` |
| G4 Watcher settings | `watcher_limits`, `watcher_policy`, `watcher_pause`, `watcher_clear_stop`, `watcher_reset_backoff` | external operator Watcher tools with `confirm: true` forced |

**Enforcement** is in the builtin catalog gate (`operator-catalog-gate.js`), before the handler:

1. never list (or a never field inside the params, e.g. a sensitive Watcher field, `mode`,
   `restart mode: fast`) → `FORBIDDEN` (403) whatever the grants;
2. unknown action or parameter → denied (`operator_act_unknown`, `operator_act_invalid_params`);
   parameters are typed ids/enums plus a short reason, the `workspace` target is never accepted
   (a run acts on its own workspace);
3. grant off → `operator_grant_required` with the grant id;
4. otherwise allowed; `lastUsedAt` is updated. The handler re-checks the decision before running.

Direct builtin calls on the never list (`todo_integration` confirm/reject/invalidate/no_code,
`todo_update` setting `plan.approvedAt`, `watcher_set`/`watcher_update` with `mode`/`enabled` or
a sensitive policy field) are also answered with `FORBIDDEN`, not merely "not allowlisted".

**Never list** (no grant can cover it): plan approval, confirming/rejecting/invalidating an
integration and `no_code` attestation (`humanAttested`), `policy_upgrade`, push and merge to a
protected/main branch, real data (delete, live `data/` migrations, backup restore), secrets and
credentials, Watcher `mode`/`enabled` and sensitive fields (`OPERATOR_NEVER_WATCHER_FIELDS`), and
the operator's own grants, prompt and kill switch. The operator prepares the matching human
card instead (decision-cards.md, "Server risk policy" and "Human channel").

**Storage and revocation.** Grants are a table `operator_grants` in the operator store (the
SQLite file that holds `operator_audit`), not `config.json`: `lastUsedAt` changes on every act
call and must not rewrite the settings file. Every decision reads the table fresh, so a revoke
applies to the next call. Rows with an unknown grant id are ignored (reported as `rejected`).

**Who may change grants.** Only the owner (Settings → MCP → MCP operator → Internal operator
grants, via the human-only routes above) and the external operator (`operator_settings_set`
section `operatorGrants`, lease + confirm + reason). `setOperatorGrant` refuses any other
principal with `403 operator_grant_self_change`; the internal operator has no tool for it and
`operator_act set_grants` is forbidden.

**Audit.** Each `operator_act` call writes one gate row (`allowed` / `denied` / `forbidden`, the
reason, `grant`, `principal: internal_operator`, redacted params, run id) and, when it ran, one
result row (`succeeded` / `failed` with a 500-character result summary). Grant and revoke write a
row with `tool = operator_grants` in the same transaction as the change.

**Lease.** An act takes the per-workspace operator lease under the reserved identity
`operator_internal`; while an external operator holds it the act fails (`operator_lease_held`),
and the external `takeover=true` remains the emergency override; `operator_handoff release=true`
hands the lease back after an emergency (docs/mcp/OPERATOR-PLAYBOOK.md §12).

**G3 protected paths** (`OPERATOR_PROTECTED_PATHS`, ADR decision 6): the grant table and
operator code (`lib/operator/`), the tool gate and operator tools (`lib/mcp/builtin/catalog.js`,
`lib/mcp/builtin/operator-run-tools.js`, `lib/mcp/mcp-external-operator-tools.js`,
`lib/mcp/operator-settings-sections.js`), the decision-resolution route and human-only checks
(`lib/routes/decisions-routes.js`, `lib/decisions/`), the operator owner routes, auth
(`lib/auth.js`, `lib/local-login.js`), the supervisor and restart policy
(`lib/cretli-supervisor.js`, `lib/server-restart-policy.js`, `lib/routes/dev-actions-routes.js`),
the operator journal and `server.js`. `restart_request` computes the delta itself (`git diff
--name-only <boot HEAD>` plus untracked files; the HEAD is recorded when the scheduler starts) and
refuses with `operator_restart_protected_path`, `operator_restart_unsupervised` or
`operator_restart_delta_unknown`; the operator then reports it and the owner decides. A durable
restart intent with drain/confirm after boot (decision 6 steps 1–4) is not implemented yet: the
request goes straight to the existing drain restart, which itself refuses while delegations run.
