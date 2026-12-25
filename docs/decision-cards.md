# Decision cards (ADR)

Status: accepted for the server registry, request protocol, UI and host-gate adapters. Push actions are covered by `lib/decisions/decision-push.js`; the autonomy ladder is described below.

## Contract

The server stores decisions in the storage worker (`data/decisions/decisions.sqlite`, store `store.decisions`, handlers `lib/storage/decisions-store.js`, schema v8 in `lib/storage/schema/0008-decisions.js`, runtime `lib/persist/decisions-runtime.js`). Mutations are receipt-wrapped worker commands: `decisions.create` (dedupe lookup, superseding older pending cards of the same gate and insert in one transaction) and `decisions.change` (compare-and-swap on the card `revision`). The runtime bootstraps the file on first use (there is no legacy dataset) and then starts the worker with `create: false`. A card has `id`, `kind`, a subject identifier and its `updatedAt` compare-and-swap token, `title`, `summary`, `evidence[]`, two to four `options[]` (`id`, `label`, `effect`, server-classified `risk` and `reversible`), `recommended`, `why`, `confidence`, `expiresAt`, `onTimeout`, `dedupeKey`, `producer`, `status`, and `revision`. `GET /api/decisions` returns pending cards and the store revision; `POST /api/decisions/:id` takes `{optionId, expectedRevision}`. Any changed subject is stale and disappears from the pending list. The same gate and subject revision create one card. A resolution writes an independent audit line to `data/approvals/decisions-audit.jsonl`, never the existing approval audit. `decisionsChanged` carries the store revision on the chat-list WebSocket channel. The list never waits for Git: an `integration` card whose merge check is older than a minute is returned as stored, and a new one may be missing from that reply. A background sync, one workspace at a time, then runs the checks and announces changed cards with `decisionsChanged`. Confirming always checks the current state again.

The first producers derive cards from a todo whose plan awaits approval or whose integration is awaiting. Plan approval executes the same `updateTodo` plus plan-review synchronization as `PATCH /api/todos/:id`; integration uses the same confirm, reject, and no-code service methods as `POST /api/todos/:id/integration`. Confirmation and no-code pass `humanAttested: true` only after the decision route verifies the human channel. Agents may create cards; they cannot resolve them through MCP.

## One-time project permissions

`chat_send` and cross-project `todo_start` share a human-only decision flow.
Approval covers one operation from the requesting chat to the displayed target.
It grants no ongoing project access. Cancellation and timeout run no operation.

To add an operation, register its tool, allowed actions, delegation rule, intent,
selection check and execution adapter in `lib/decisions/project-permission-policy.js`.
The dedicated producer calls `permissionSource` before looking up the target,
then uses `requestProjectPermission` and `projectPermissionResult` to return the card.
Include all effect-changing arguments in the intent. Retries with the same key
must preserve that intent and the original selection snapshot.

On confirmation the server checks the human session, stored card, revision,
choice and source chat again. The adapter must revalidate the destination and
operation-specific preconditions immediately before acting. The audit records
the selected task ID and omits the list of task suggestions.

## Card context format

Cards that ask the owner to judge a situation share one context format, defined by the Scout triage cards and reused for the other producers through `lib/decisions/decision-context.js`. The store persists only `summary`, `evidence[]` and option `label`/`effect`, so the format lives in those fields:

- `summary` has four markdown sections in this order: `## What it is`, `## What was done`, `## What remains`, `## Risk`. The UI shows them as labelled blocks translated by section key. Cards stored before these English headings carry the Polish markers (`## Co to jest`, `## Co zrobione`, `## Co zostało`, `## Ryzyko`); `parseDecisionContext` and the UI parser still read them, nothing writes them anymore. Each section is clipped to 420 characters so all four fit the 2000-character summary. `composeDecisionContext` writes this layout byte-identically to Scout triage summaries; `parseDecisionContext` reads it back. Headings are the shared markers and stay English. Server-written section text, option labels/effects, fallback options and card titles follow the communication language (`lib/communication-language.js`: Settings → Interface → Agent communication language; `auto` follows the interface language the client last reported) and are fixed when the card is created; the strings live in `lib/messages.js` under `decisions.*`. Agents get the same language through the `[COMMUNICATION LANGUAGE]` prompt block, so the question and options they write match.
- `evidence[]` uses `{ kind, ref, note }` entries (the Scout shape). Domain objects that existing consumers read stay in place (the integration summary remains the first entry of an `integration` card).
- Each option's `effect` states the consequence of choosing it. Option ids are unchanged, so existing resolvers and dedupe keys keep working; an already pending card for the same subject revision keeps its old text until the subject changes.

| Kind | Producer | Evidence kinds | Options (consequence in `effect`) | Executor |
| --- | --- | --- | --- | --- |
| `plan_approval` | todo adapter (`syncDecisionCards`) | `plan` (revision + excerpt), `review` (plan review state), `changelog` | `approve`, `reject` | human-only: plan service, never the triage executor |
| `integration` | todo adapter; also created by a triage closing action | integration summary object, `review` (code review state), `commit` (source commit, if any), `changelog` | `confirm`, `reject`, `no_code` | human-only: integration service, never the triage executor |
| `needs_human` | Watcher blocked report (`createWatcherHumanDecision`) | `report` (cycle, outcome, reason), `todo` per reported todo (max 5), `changelog`, `harness_limit` when detected | producer options or the fallback `reply`/`defer`, kept as given | answer delivered to the orchestrator chat (`decision_response`) |
| harness limit (a `needs_human` card) | same, when the report text names a quota / usage or rate limit / 429 | as above plus `harness_limit` (`ref` = harness, e.g. `antigravity`) | as above | as above; the risk section warns that retrying before the reset fails again |
| `rescope` (`cancel_unconfirmed` slot) | host-gate adapter (`gateContext`) | `delegation` (id, revision) | `confirm`, `wait` | the existing confirm-stop route |
| `triage_proposal` | Scout / operator | `commit`, `file`, `test`, … | packages of allowlisted actions | the triage executor |

Only `triage_proposal` options carry allowlisted action packages. None of the other kinds above has an option that maps to an allowlisted action, so none is routed to the triage executor; dispatch in `executeDecision` stays by kind, an allowlisted action id sent to a human-only card changes nothing, and gate cards refuse it as `unknown_option`. Human-only kinds keep their risk, human channel and the absence of gestures, push tokens, timeouts and automatic decisions. Not covered: the `integration` card created by a triage closing action keeps its producer summary (the closing reason) and evidence, because `lib/decisions/triage-proposal.js` is outside this change; it is deduplicated with the todo-adapter card, so whichever is created first is shown. Scope requests (`needs_rescope`) have no card of their own; they reach the owner through `extend_scope` in operator or triage proposals.

## Messages between existing chats

Use `chat_send({ chat, text, idempotency_key })` with an ID from `chat_list` or `chat_show` (at least eight characters). A recipient in another project requires explicit `scope: "all"`. Copy the returned `cretli-widget id=…` line into the answer. The `chat_send` card displays the exact trimmed message as plain text, up to 4000 characters. Only the human can choose `send` or `cancel`. Approval covers transmission only. It can start a turn in the destination chat.

A busy recipient receives the message through the persistent mailbox when idle. Repeat the same arguments to check delivery. A delivered message means the recipient accepted the turn. It does not imply the agent completed any work. A different message needs a new key.

## Server risk policy

| Kind | Minimum risk | Reversible | Human only |
| --- | --- | --- | --- |
| `plan_approval` | high | no | yes |
| `integration` | high | no | yes |
| `policy_upgrade` | high | no | yes |
| `doc_proposal` | medium | no | yes |
| `operator_proposal` | medium | no | no (never auto-decided, no metacard, no push token) |
| `triage_proposal` | medium (each option: its riskiest action, see [Triage proposals](#triage-proposals)) | no | no (never auto-decided, no metacard, no push token) |
| `needs_human`, `permission`, `question`, `browser_consent`, `scout_finding`, `lesson_candidate`, `rescope` | medium | no | no |

A producer may raise risk or mark a card irreversible; it cannot lower risk or make a kind reversible. Each option receives at least the card's risk and no more reversibility than its kind. `onTimeout=recommended` requires server-classified low risk, reversibility, and a non-human-only kind; with the current table, no kind qualifies. Human-only cards must be decided by an explicit UI action, with no gesture, push action token, timeout recommendation, automatic decision, or autonomy policy.

Docs proposals are reserved for the Docs service and `doc_propose_*` tools;
`decision_request` refuses this kind. Their payload is stored in the card (up to
128 KiB), with note hash, root identity and link revision preconditions. Human
apply uses the Docs service; rejection changes nothing. Conflicts mark the card
stale. See [Workspace Docs](docs-module.md#agent-proposals-and-human-approval).
They never get autonomy metacards, gestures, voice approval or push action tokens.

## Operator proposals

`operator_proposal` cards carry a typed proposal about a todo (`lib/decisions/operator-proposal.js`). An operator (agent, MCP bearer) can only **create** one, with `operator_propose` (or `createOperatorProposalCard`); it cannot resolve it. The owner resolves it on the human route `POST /api/decisions/:id` (cookie session + CSRF, `isAgentSessionRequest` is rejected with 403). The route claims the card (`pending` to `deciding`, CAS on `revision`) and `executeDecision` dispatches the kind to `executeOperatorProposal`; no new route and no LLM rerun. Options: `approve`, `reject`.

| Action | Params | Effect on approve |
| --- | --- | --- |
| `extend_scope` | `files?`, `reason?` | `acceptWorkspaceWatcherScopeRequest` for the open scope request (fails if none) |
| `defer_todo` | `reason`, `until?` | status `deferred` with reason / date |
| `mark_ready_for_integration` | `reason?` | changelog mark only; confirmation stays the human-only `integration` card |

Params are validated at creation and again at execution. Unsupported actions, and human-only matters (`approve_plan`, `confirm_integration`, `policy_upgrade`, `doc_proposal`), are refused (`VALIDATION` at creation, `unsupported_action` at execution); for those the operator uses the existing `plan_approval` / `integration` cards. The subject holds the todo `updatedAt`; every effect compares it with the current todo, and a changed todo makes the card `stale` with no effect (the pending-card sync also stales it). `dedupeKey` is `operator_proposal:<workspace>:<todoId>:<hash(action, params)>`, so the same todo revision and matter give one card. Approval and rejection are written to the operator journal (`decision` note) in addition to `decisions-audit.jsonl`. The kind is excluded from autonomy promotion (`AUTONOMY_EXCLUDED_KINDS`) and from push tokens.

## Triage proposals

`triage_proposal` cards (`lib/decisions/triage-proposal.js`) carry 2–4 options, each with a **package** of allowlisted actions on one todo (the card subject), plus “Inna odpowiedź…”. A producer (operator via `operator_triage_propose`, later the Scout) can only **create** the card with `createTriageProposalCard`; `decision_request` refuses this kind. The owner answers on the human route `POST /api/decisions/:id`; the server then runs the chosen package deterministically, without an LLM. Existing `operator_proposal` cards (approve/reject) are unchanged.

Packages are validated at creation and again at execution (a stored package that no longer validates makes the card `stale` with no effect). Risk comes from this server registry, never from the producer: an option gets the risk of its riskiest action, at least `medium`; options are never reversible.

| Action | Params | Effect | Risk |
| --- | --- | --- | --- |
| `append_note` | `text` | appends an “Owner note (triage)” section to the body | medium |
| `set_ready` | `note?` | status `ready`, optional note appended to the body | medium |
| `defer_todo` | `reason`, `until?` | status `deferred` with reason / date | medium |
| `move_todo` | `parentId` (empty = root) | moves the todo | medium |
| `start_plan_review` | `reason?` | changelog note and reset of the Watcher plan request markers, so the next tick requests a plan / plan review | medium |
| `extend_scope` | `files?` | `acceptWorkspaceWatcherScopeRequest` for the open scope request | medium |
| `create_port_leaf` | `title?`, `note?` | new root-level `idea` leaf “Przenieść na obecny kod: …” with `sourceTodoId` = this todo | medium |
| `reject_stale_patch` | `reason?` | `rejectWorkspaceTodoIntegration` (the todo must be its own integration target) | high |
| `close_with_commit` | `commit?`, `reason?` | **only** creates a human-only `integration` card (options `confirm`, `no_code`; recommended `confirm`) | high |
| `close_no_code` | `reason?` | **only** creates a human-only `integration` card (recommended `no_code`) | high |

A closing action must be the last action of its package; the integration card it creates is deduplicated with the gate-derived one (`integration:<workspace>:<todoId>`) and stays pending until the todo is integrated. Outside the allowlist and manual-only: data cutover/migrations, deletion, push/merge, security settings and secrets (refused with `VALIDATION`).

**Execution.** The route claims the card (`pending` to `deciding`, CAS on `revision`). Step 1 uses `subject.updatedAt`; later steps use the exact revision returned by their preceding operation. The claimed card records write-ahead intent before each step and `triageProgress.stepsDone`, results and `chainUpdatedAt` after all its effects finish. A foreign revision stops the package as `stale`/409 with its completed steps, including a foreign write that preserves all content except `updatedAt`. Tokens in changelog/integration reasons are for audit readability, not proof of ownership.

After a crash the human reopens the stranded claim (`POST /api/decisions/:id/reopen`) and answers the same option. The executor skips recorded steps and adopts an unrecorded todo write only if its durable operation receipt proves that `currentRevision === resultRevision`. It then completes any interrupted domain effects before recording the step. There are no timestamp windows. A failure after a committed effect preserves the intent and returns the card to `pending`; a different option is refused. A first failure with no possible effect clears intent, except port creation, whose acknowledgement may have been lost before the subject todo was written. A second answer to a decided card gets 409. Changelog, operator journal and `decisions-audit.jsonl` retain the resolution trail.

**Other answer.** `__other__` with a non-empty `reason` is delivered as a `decision_response` notice to the operator chat (`subject.operatorChatId`, else the todo's orchestrator / chat), which runs actions itself or creates a follow-up card. Dependent cards appear on their own: for example after `start_plan_review` the plan review runs, and a plan waiting for approval gets its `plan_approval` card from the pending sync.

**Review mode and limits.** `GET /api/decisions?review=1` returns only the oldest pending `triage_proposal` card (`items` has at most one entry, plus `review: {headId, pending}`), the same for every client. Answering a card other than the current head still works (CAS on `revision`); a second client answering the same card gets 409. At most `triageDailyLimit` (default 10, `data/decisions/autonomy.json` policy, editable with `PUT /api/decisions/policy`) new triage cards per workspace and UTC day, counted at creation; beyond it creation fails with code `TRIAGE_DAILY_LIMIT` (a replay of an existing card is not refused). This is independent of `dailyGestureLimit`, which limits gestures. The kind is in `AUTONOMY_EXCLUDED_KINDS` and `NEVER_TOKEN_KINDS`: no automatic decisions (todo bd1356b6), no metacard, no push token.

**Review UI.** The Decisions panel and the Todo toolbar show “Backlog review (N)” while pending `triage_proposal` cards exist. It opens the one-at-a-time view (`cr-decision-review`): the server head of `?review=1` with context, evidence, the recommended option first, the other options and the free-text Other answer, plus the daily limit from `GET /api/decisions/policy`. An answer is sent only after an explicit “Answer” on the human route (`gesture: false`, `detailsOpened: true`), then the next head is loaded. The UI only displays the server rules: a 409 (answered elsewhere or changed) shows a message and moves to the current head; `TRIAGE_DAILY_LIMIT` and `DETAILS_REQUIRED` get their own messages. E2E: `tests/e2e/decisions-review.spec.js` (desktop and 390 px).

### Durable recovery format

Todo records carry an internal `operationReceipts` map keyed by operation id. Receipt version 1 stores `operationId`, `requestDigest`, `expectedRevision`, `resultRevision`, `result` (immutable continuation data) and `documentDigest`. Triage uses a stable card/step operation id; the SHA-256 request digest covers the validated option/package step, workspace, subject and input revision. The receipt and todo mutation are committed together, after tree normalization has produced the final revision. Replaying the same id/digest/input revision returns the receipt without rewriting the todo; another digest or input revision is a conflict. Receipts are not evicted: at 512 operations per todo, a new operation fails closed with `LIMIT`. Port leaves also retain `creationOperation` provenance, so their identity survives pruning of the ordinary creation-idempotency map.

The durable phases are intent in the decision, todo plus receipt, conditional domain completion, and completed progress in the decision. Continuation snapshots in `result` identify the original Watcher slots, registry record and lock. Watcher rows keep per-slot `effectGenerations` (removed slots drop their tokens; recreated slots get fresh ones); registry records get `operationGeneration` on changed writes; every newly acquired integration lock has a distinct `generation`. Replaying completion removes or changes only the captured generation. An already completed effect is a no-op, and a replacement request/result/lock is preserved. Actual storage failures propagate and keep the step unfinished. Plan reset and scope cleanup use independent slot guards, so an unrelated todo's request does not fence completion. Missing port result ids/read failures are errors, never successful empty results.

The JSON, SQLite overlay and legacy rollback backends run the same receipt-aware todo mutation. No runtime data cutover is required. The rollback backend additionally records `pendingTodoOperation` in its sidecar before the todo write: workspace, subject, operation identity/input revision and optional command-ledger identity. Startup or the next mutation reconciles this journal only when the receipt's exact subject revision and `documentDigest` prove the complete committed document and all other document hashes are unchanged. The digest excludes receipt `documentDigest` fields to avoid self-reference. An uncommitted intent is discarded; an unproven change still fails closed under the existing rollback integrity checks.

## Human channel and threat model

The UI resolution route accepts a valid cookie session with a valid CSRF token and rejects `isAgentSessionRequest(req)`. This matches the current plan approval and integration confirmation boundary. Existing `requireAuth` returns 401 without a session and 403 for a missing or invalid CSRF token. Bearer MCP, widget tokens, and agent sessions pass `requireAuth` but the decision route returns 403. `decidedBy` is set by the server from this channel, never from the request body. A single route helper owns this check so later hardening can change it in one place.

**Spoken answers.** A request from the owner's tab may carry `source: 'voice'` (voice tools: `manage` `card_confirm`, car-view `confirm_choice`). The marker is client-asserted and never grants anything: after the checks above the route only adds refusals for it (`evaluateVoiceDecisionRequest` in `lib/voice/voice-decision-policy.js`): touch-only matters (`doc_proposal`, push/merge to a protected or main branch, real data, secrets, grants, kill switch) always, and `plan_approval` / `integration` / `policy_upgrade` unless the owner's opt-in full voice authority is on and the request carries a passphrase-verified, name-confirmed binding to the card id, revision and workspace read aloud within 60 s. Attempts are audited in `data/voice/authority-audit.jsonl`, decided cards carry `source: 'voice'` in `decisionMeta` and `decisions-audit.jsonl`. Details: [voice-control-coverage.md](voice-control-coverage.md) §11 and [operator-internal-decision.md](operator-internal-decision.md) §10 (owner amendment).

An agent with shell access cannot normally call the resolution route without a human session cookie. Session cookies are persisted in `data/sessions.json`; the host permission classifier treats that file as secret. Residual risk remains for harnesses without the host permission gate: they may read the session file and impersonate the human. This is a pre-existing risk across human-only routes. Step-up verification and protection against a stolen cookie are tracked separately as todo `491d57e3`.

## Claims and crash recovery

Resolving a card first claims it with a database compare-and-swap (`pending` to `deciding`, stored with `claimedAt`); only the winner runs the side effect, then moves the card to `decided`, or to `stale` when the subject changed, or back to `pending` when the effect failed without a conflict. A `deciding` card is persistent and is **never reset automatically**: the owner may be another request or another server process still running the effect, and a process-local liveness set cannot tell. If the owner crashes between the claim and the outcome, the card stays `deciding` (hidden from the pending list) until a human calls `POST /api/decisions/:id/reopen {expectedRevision}` (same human-channel check as resolution), which is accepted only after a lease (5 minutes) from `claimedAt`. Re-running the effect afterwards is safe because every effect re-checks the subject compare-and-swap: if it already took effect, the retry ends as `stale` instead of applying twice. The tradeoff is that a crashed claim needs one manual action instead of silently retrying.

## Post-response effects and performance

A human resolve (`POST /api/decisions/:id`, also `resolve-by-token`) answers as soon as the `decided` transition is durable. The heavy follow-up work runs afterwards in `lib/decisions/decision-effects.js`:

- The `decided` write carries a `postEffects` marker (`{ status: 'pending', effects: ['continuation', 'sync'], done: [], attempts, queuedAt }`) in the same transaction, so an answer can never exist without a record of its unfinished effects.
- After the response the runner applies the continuation (see "Decision graph foundation and continuation") and then a coalesced card sync of the workspace (one running plus at most one queued sync per workspace, shared with `GET /api/decisions`). A continuation that finishes within ~150 ms still appears in the response; otherwise the response shows `continuationState.status: 'saved'` with `running: true` and `retryable: false` (the runner is still applying it, so the UI offers no "Retry"; reads of the card while the runner works show the same) and the client sees the outcome through `decisionsChanged`. Status codes are unchanged. Todo change notifications use the same coalesced workspace sync.
- A failed effect sets `postEffects.status: 'failed'` with `lastError`, `lastErrorAt` and `attempts`, appends a `post_effect_failed` event to the card and is retried with backoff (1 s, 5 s, 30 s, 2 min, 10 min). After 5 failed attempts (`DEFAULT_MAX_EFFECT_ATTEMPTS`) the marker stays `failed` with `terminal: true`: no timer, no restart replay, no more revision bumps or broadcasts. Only a human retry re-arms it with `attempts: 0` (`POST /api/decisions/:id/effects/retry`, also done by `POST /api/decisions/:id/continuation/retry`; event `post_effect_retry`). Effects are idempotent (continuation claim compare-and-swap, sync is a reconciliation). A finished run sets `status: 'done'`.
- After a restart, unsettled non-terminal markers (`pending`/`failed`) are replayed in pages of 200 by `seq` cursor (each page settles, or waits at most 30 s, before the next is read; the whole backlog in one pass) on the first decisions request or 10 s after start, whichever comes first (`CRETLI_DECISION_EFFECTS_REPLAY=0` disables it). A stopped runner writes nothing more, so the next process owns the replay.

Hot routes never load the decided history. The open-card list is an index range on `(workspace_key, status)`. The anti-reflex state, the autonomy streaks and the rejected-plan check come from `decisions.summary`, computed in the storage worker from a per-workspace projection of decided cards; continuation reconcile reads decided cards by continuation status from the same projection and by primary key. The projection is patched by the worker's own writes and dropped when the store revision, the connection's `PRAGMA data_version` (which only changes on commits of other connections) or an unconfirmed patch (a write that died before its revision bump) shows a change it did not track; the `data_version` check closes the revision ABA of a rolled back bump followed by exactly one foreign write (`tests/decisions-list-perf.test.js`).

## Periodic stale-decision archiving

A background periodic job (`decision_stale_archive` in `lib/decisions/decision-stale-archive-worker.js`, registered at delegation runtime boot on the shared `lib/periodic-job-runner.js` every 60 s with 5 s jitter) sweeps all workspaces that have `pending` cards and archives deterministically stale ones without waiting for the Decisions panel to be opened:

- **Deterministic criteria only (no LLM, no option/timeout execution):** a pending card is archived when it has a valid `expiresAt <= now` (`staleReason: "expired"`) or when the strict freshness check (`loadDecisionFreshness(..., { strict: true })`) confirms a staleness reason (`todo_missing`, `todo_done`, `todo_status_changed`, `integration_changed`, `blocker_cleared`, `scope_changed`, `plan_approved`). Read errors propagate in strict mode and are counted as errors rather than falsely treated as `todo_missing`. For ordinary chat questions without expiry or todo links, the worker also checks the latest 200 history records. Two manual prompts after the question with a successfully completed turn between them retire it as `chat_continued`. This never selects an option. Host gates, high-risk questions and human-only decisions are excluded. Other cards without expiry and without stale todo relations stay untouched; integration cards raised for already-done todos remain current.
- **Atomic CAS and audit:** transitions use `changeDecision(..., 'stale', { staleReason, archivedAt, archivedBy: { kind: 'periodic-worker' } }, 'pending', { key: 'archived:periodic-worker', type: 'stale_archived', ... })`. A lost CAS is skipped cleanly; `deciding` cards (including those with expired leases) are never touched.
- **Health metrics:** `/api/health` (`periodicJobs`) reports only aggregate counts (`scanned`, `archived`, `skipped`, `errors`), never card titles or ids.

## Structured human requests

`watcher_report` and `watcher_update action=report` accept `options`, `recommended`
and `why` for `outcome=blocked, reason_code=needs_human`. Supply 2–4 options with
`label` and `effect`, optionally `id` (otherwise `option_1`, `option_2`, …).
`recommended` identifies one option; `why` explains the recommendation in one
sentence. Risk and reversibility come from the server registry, never from a
producer's assertion that an action is safe. The server writes the card summary
and evidence in the [shared context format](#card-context-format) from the report
message and the reported todos; the report message is the “what it is” section.

Validation is soft for Watcher reports: missing/incomplete options, an invalid
recommendation or missing justification still close the cycle. The card uses
“Odpowiedz w czacie” and “Odłóż”, the MCP result includes `warning`, and the durable
`watcher.decisionProducerViolations[chatId]` counter increases once. Replaying a
report neither increments this counter nor creates another card. The report is
stored before card creation; a card storage failure returns a warning and the
same report can be retried to create the card.

`decision_request` is available in Agent, Plan, Ask and Scout contexts. It only
creates or reads cards; it cannot resolve them. Creation requires `title`, a
stable `idempotency_key`, 2–4 complete options, `recommended` and `why`. Unlike
Watcher reporting, invalid direct requests are rejected. `kind` defaults to
`question`. `onTimeout=recommended` is refused for every `humanOnly` kind and
any kind not classified as low risk and reversible. Repeat with the same key,
or pass `decision_id` to read an existing request owned by the calling chat.
`wait_ms` optionally polls for completion, capped at 24 seconds per call; repeat
calls to keep waiting. A timeout returns a pending card and does not choose an
option. Workspace and source-chat scope apply to reads as well as creation.

Cards expose `otherOption` (“Inna odpowiedź…”) separately from the 2–4 choices.
The human resolution route accepts `optionId=__other__` with non-empty `reason`.
For request and Watcher cards, a selection or free-text answer is delivered to
the source chat as a notice with action `decision_response`; its JSON text
contains `decisionId`, `kind`, `optionId`, `option`, `text` and related `todoIds`.
The decided card also retains this structured `response`. Options describe work
for the source orchestrator; the adapter does not execute producer-supplied code.
The decision stack UI is implemented in a separate leaf.

**Multiple choice.** `decision_request` accepts `multiple: true` when the options are not
mutually exclusive (for example several independent next steps). The card then shows the options
as toggles with a checkbox mark and a "Confirm selected (n)" button; nothing is preselected,
including the recommended option. One tick is sent as an ordinary answer. Several ticks are sent
as `optionId=__multi__` with `optionIds` (one or more distinct ids of the card); the route refuses
unknown ids, a card without `multiple`, gesture (swipe) answers and spoken answers. The decided card
keeps `response.optionIds` and `response.options` in card order, and the asking chat is woken with
every chosen option listed. `multiple` is ignored for `needs_human` cards, whose todo continuation
follows a single answer, and the swipe deck never offers a gesture on a multiple-choice card.
`__multi__` is reserved and cannot be an option id.

**Dropping a question.** A pending `decision_request` card also has a "Drop question" button
(card, chat widget and deck), for a question the conversation has moved past. It goes through
the same undo window and then calls the human-only `POST /api/decisions/:id/dismiss`, which
closes the card as `stale` with `dismissedAt`/`dismissedBy`. No option is chosen and the source
chat is not woken; an agent that still reads the card is told it was dropped unanswered.
Host gates, todo gates, project permissions and Watcher cards have no such button, because
work waits for their answer.

**Delivering an answer.** After the undo window the answer is stored in this browser
(`cretli-decision-answers` in localStorage: chosen option, own text, card id and revision) and sent
in the background (`app_front/features/decisions/decisionAnswerDelivery.js`). A lost connection, a
20 s timeout or a 408/502/503/504 reply is retried, also after a reload. The server applies an answer
with compare-and-swap on the card revision, so a repeated request cannot apply it twice; a 409 after
an attempt with an unknown outcome is checked against the card before it is reported. Any other
refusal ends the delivery and brings the card back. An answer older than one hour is not sent any
more, only checked. Logout and a 401 session boundary remove stored answers. The dialog of a pinned
decision closes as soon as an answer is picked: a toast offers the undo (which reopens the dialog)
and later reports the result.

## Decision graph foundation and continuation

A card may carry a versioned `origin` (`schemaVersion`, `kind`: `watcher_report`
with `cycleId`/`chatId`/`reportId`; absent on legacy cards, which read as
`origin.kind = "unknown"`) and `relations` (`todoIds`, `chatId`, `cycleId`,
`scopeVersion`, `supersedes`; `supersededBy` on the replaced card). References are
kept as recorded; the read model flags todos that no longer exist
(`todos[].missing`) and a changed scope (`scopeChanged`). No Git or patch evidence
is invented: only real evidence is attached.

Each card holds an append-only, idempotent `events[]` log (cap 200). Events are
keyed (`proposed`, `answered`, `superseded`, `continuation_*`); a key already
present changes nothing. The `proposed` and `answered` snapshots are written once
and never rewritten. The `proposed` snapshot is deliberately compact (title, option ids + short labels, recommendation, origin/relations) so it does not duplicate the card body into the pending byte budget. `GET /api/decisions/:id/events?cursor=<seq>&limit=<n>`
pages the log (`nextCursor` is the last seen `seq`).

`needs_human` options carry an explicit `continuation` intent (`resume`, `defer`,
`none`); “Inna odpowiedź…” on a structured card means `resume`. The `continuation`
record on a decided card moves `saved → applying → waiting | applied | none |
failed`, and `waiting → resumed` only when a Watcher cycle really started with the
answer in its prompt, tracked per todo (`resumedTodoIds`): a multi-todo card becomes
`resumed` once every todo got its context. When one todo's cycle prompt cannot carry the
answer (`prompt_too_long`), the continuation stays `waiting` and the error is recorded per todo in
`continuationState.deliveryErrors`; sibling todos and later cycles still receive the answer. Answer-only options (no explicit
`continuation`, legacy cards) also go to `waiting` (`waitingFor: next_cycle`) without
resuming or nudging the scheduler, so the choice and free text still reach the
next cycle of each blocked todo. `applying` is a compare-and-swap claim (`decisions.annotate`),
a stale claim (>60 s) can be taken over. `GET /api/decisions` (needs_human cards),
`GET /api/decisions/:id` and the resolve response return the read model:
`projectName` (last path segment, never a full path), `todos[{id,title,missing}]`,
`question`, `continuationState` (`status`, `waitingFor`, `error`, `retryable`,
`answer`). `POST /api/decisions/:id/continuation/retry` (human session + CSRF,
workspace-scoped, idempotent) re-runs a failed or stranded continuation without
changing the choice and without bypassing any scheduler gate. A decision never
approves plans, reviews, integration or permissions. See
[Workspace Watcher](workspace-watcher.md#durable-answer-and-continuation).

The Decisions panel renders the safe `projectName`, `todos`, `question`, option
labels/effects, recommendation and continuation state from this read model. A
free-text answer draft is kept in browser local storage by decision ID until a
successful response. The answered card displays the stored response and current
continuation state separately from task completion; `resumed` means the answer
reached a real cycle, not that the todo succeeded. Retryable continuation states
expose the retry route above, and failures remain visible if retry fails.

Options, the free-text answer and the done line come from the shared decision
options component (`app_front/features/decisions/decisionOptions.js`), the same
one the `decision` chat widget and the consent cards use: the recommended option
is primary with a "Recommended" label, the others secondary, `effect` and the
continuation intent sit under each label, "Another answer…" is an expandable
field on the card itself, and a decided card shows the chosen option and who
resolved it (`decidedBy.kind`). See [chat-widgets.md](chat-widgets.md#decision).

### Which card holds a todo

An open (`pending` or `deciding`) `needs_human` card holds exactly its own
`subject.todoIds` back from the Watcher (`awaiting_human_decision`).
`listPendingDecisionsByTodo` (`lib/decisions/decision-continuation.js`) maps each
held todo to the card, `{ id, title, recommended, createdByChatId }` (the newest
card when several name the same todo); `listPendingDecisionTodoIds` is its key
set. The same reference is exposed as:

- `pending_decision` on `todo_show` for a leaf (read live from the decision
  store, so it disappears once the card is resolved);
- `pending_decision` on each `awaiting_human_decision` entry of the Watcher
  decision `rejections` ("Why?"), from the snapshot's `pendingDecisionsByTodo`.

Any chat of the same workspace shows the card with
`widget_show { type: "decision", props: { decision_id } }`, not only the chat
that created it (`createdByChatId`, for a Watcher card the ephemeral cycle chat),
so the human can resolve it inline in the chat they are working in. The widget
read is workspace-scoped and read-only (`readDecisionInWorkspace` in
`lib/decisions/decision-request.js`); a card of another workspace is refused with
`OUT_OF_SCOPE`. `decision_request { decision_id }` keeps its chat scope, and the
resolution stays a human action. `decision_request`, `widget_show`, the
`todo_show` hint and the Watcher cycle prompt all say so.

For `needs_human` cards, Details loads `GET /api/decisions/:id/events` in pages
of 50 using `nextCursor`. The timeline shows proposal, answer and continuation
events, provenance, related todos and typed references. Missing todo or source
records are labeled unavailable; the UI does not reconstruct deleted artifacts.
The history is a linear list rather than a full relation graph. Existing
non-`needs_human` cards keep their current details and resolution flow.

### Explain (freshness check and AI explanation)

Every card in the Decisions panel and in the `decision` chat widget has an
**Explain** button (shared card component, `app_front/features/decisions/decisionExplain.js`).
It calls `POST /api/decisions/:id/explain` (human session + CSRF, workspace
scope; `{ lang }` in the body) and shows two things under the card:

1. **Freshness, deterministic (no model call).** `computeDecisionFreshness` in
   `lib/decisions/decision-explain.js` compares the card with the current state of
   its related todos (`relations.todoIds`, else `subject.todoIds` / `subject.todoId`)
   and returns `{ stale, reason, reasons[] }`. Reason codes: `card_closed`,
   `todo_missing`, `scope_changed` (same scope version as `presentDecision`),
   `todo_done` and `todo_status_changed` (the todo's `activity` log has a status
   transition after `createdAt` and the todo did not come back to the status the
   card was raised for; a todo that was already done when the card was created,
   such as the leaf of an integration card, is current), `integration_changed` (same rule for the integration
   state), and `blocker_cleared` (a structured `needs_human` card whose todo is
   still `idea` but no longer has a `blocked_reason`), and `plan_approved` (a
   plan-bound card whose todos were all approved after it was raised, see
   "Closing plan questions on approval"). This is shown even when AI
   explanations are off.
2. **AI explanation, advisory only.** Four short sections: `origin` (where it
   comes from), `about` (what is being decided), `options` (what each option
   does) and `freshness` (restates step 1, never contradicts it). The model gets
   the card (title, question, summary, evidence, options with effect/continuation,
   recommended, why, risk), origin/relations, the current state of the related
   todos (status, blocked reason, integration state; no body or plan text), the
   step-1 result and the tail of the source chat (40 events, last 2400 chars).
   Card and chat text are masked for secrets (`maskSecrets`: the shared
   `key=value` redactor plus the token shapes the AI quick replies refuse) and
   the prompt marks them as untrusted data; runs of `<<<`/`>>>` inside them are
   shortened so they cannot close or open the prompt's DATA/CHAT blocks. The output is plain text per
   section (masked again, clipped), rendered as Lit text with an "AI opinion"
   label; it contains no links or actions.

Provider: `resolveTitleProvider(autoTitle, settings, { httpOnly: true })`, the
same HTTP-only one-shot layer as chat titles and AI quick replies, never a
CLI/subscription agent and no new provider. Limits: 12 s timeout, 450 output
tokens, usage-ledger feature `decision-explain` (recorded as `other`). The
result is generated only on click and cached in memory per card id + revision
(+ language and the freshness reasons, so a card that became stale is explained
again); a second click on the same material makes no provider call.

The explanation never writes the decision store: `recommended`, `risk`, options,
status and `revision` stay unchanged, and nothing is resolved automatically.

Setting: `decisionExplain.enabled` in `config.json`, switched by the "AI
explanations" checkbox at the top of the Decisions panel
(`GET`/`PUT /api/decisions/explain/settings`, PUT is human-only; `enabled: null`
restores the default). When unset it is on exactly when an HTTP-only title
provider is configured. Off: Explain shows only the freshness check.

The server helper `createOnDemandAiSummary` and the client block
`renderAiSummary` (`app_front/features/decisions/aiSummary.js`) are generic, so
other decision-like widgets (todo plan approval, consent cards) can add the same
optional on-demand summary with their own prompt and cache key; only decision
cards use it so far.

## Host-gate adapters

`lib/decisions/gate-adapters.js` mirrors six existing human gates as cards (`producer: host-gate-adapter`). Every effect runs only after the registry route has verified its existing human session and CSRF channel. Browser and cancellation adapters invoke the same handlers as their REST routes, preserving their scope checks. Permission/question adapters invoke the existing harness reply functions, and Scout/lesson adapters use the same domain functions as `scout_findings`/`lesson_update`. No adapter adds an authorization channel. A card for a gate that is no longer open becomes stale. Fixed-action gates set `otherOption: null`; question cards also accept a validated Other answer through the original harness question payload.

| Gate | Card options | Resolved through |
| --- | --- | --- |
| Agent permission (Claude, OpenCode, Qwen) | `once`, `reject` | the harness permission reply handler (`handleClaudePermissionReply`, `opencodePermissionReply`) |
| Agent question (OpenCode, Claude, Qwen) | up to four complete answer sets; `reject` when space permits; Other answer | the harness question reply handler (`opencodeQuestionReply`, `handleClaudeOpenCodeQuestionReply`) |
| Browser consent | `once`, `allow`, `deny` | `POST /api/browser/consent/:id` with the `chatId` carried in the card subject |
| Scout proposal | `accept`, `reject` | `acceptScoutFindings` / `rejectScoutFindings` (todo creation still follows `scoutAutoCreate`) |
| Lesson candidate | `activate`, `withdraw` | `updateLesson` with the `expected_revision` stored in the subject |
| `cancel_unconfirmed` slot | `confirm`, `wait` | `POST /api/delegations/:id/confirm-stop` (`delegation_stop_ok`); `wait` changes nothing |

First answer wins: the chat reply and the card reply share the harness waiter or reply claim, so a late card reply gets `stale` (HTTP 409), and a late harness callback returns `false`. OpenCode claims a question synchronously before awaiting its HTTP reply and releases the claim on failure so the human can retry. Permission replies retain the existing approval guard and audit.

Question cards retain the full question form as evidence. Larger forms show a compact subset of complete answers plus Other; a single answer can be entered as a label, while multiple questions or multiple selections accept an array of label arrays. The adapter validates question count, selection cardinality and allowed labels before calling the harness. Custom text is allowed only for a custom or open question. The existing chat form remains available for richer interaction. The old views (`openCodeInteractive.js`, `scoutFindingsInboxView.js`) are unchanged; the chat browser consent card is now the `consent` chat widget (docs/chat-widgets.md).

### Unsupported harnesses

Codex and Cursor SDK have no verified host permission gate (see [the permission-hook ADR](approval-permission-hook.md#codex-and-cursor-sdk-no-verified-host-gate)). Native permission/question host-gate cards are unsupported for those harnesses; the adapters do not infer a pending gate from assistant text or replace harness policy. Their native approval behavior remains with the harness. Explicit `decision_request` cards remain available independently of host permission support.

Source changes schedule coalesced, best-effort card synchronization; failure leaves the original gate and fallback view intact. A decisions GET reconciles the current source state as well. Gate cards follow the chat's logical workspace, including runs in a worktree. Browser subjects retain both `consentId` and `chatId`; replies always supply that `chatId`. Lesson subjects retain `expected_revision`, and activation or withdrawal uses that CAS value. Cancellation subjects use the delegation revision; confirm-stop checks it before releasing the slot. Choosing `wait` only dismisses that revision of the card and leaves the slot occupied.

## Autonomy ladder, metacards and metrics

`lib/decisions/decision-autonomy.js` holds the policy (`data/decisions/autonomy.json`: `upgradeThreshold` 20, `dailyGestureLimit` 50, `controlEvery` 20, `undoWindowMs` 5 min, `triageDailyLimit` 10, `autoDecideKinds`) and the statistics. Humans edit the thresholds with `PUT /api/decisions/policy`; `autoDecideKinds` changes only when a `policy_upgrade` card is accepted.

- **Statistics.** `computeDecisionStats` groups human-decided cards by kind, producer `harness` and diff-size bucket (`small` < 50, `medium` < 300, `large`; producers pass `diffSize`/`harness` to `createDecision`): recommendation vs other option, median time to decision (`decidedAt - createdAt`) and median time on card (`decisionMeta.openedMs`, sent by the UI).
- **Metacard.** After `upgradeThreshold` consecutive human decisions of one kind that chose the recommendation, `proposePolicyUpgrades` creates a `policy_upgrade` card (one per kind, deduplicated). Accepting it adds the kind to `autoDecideKinds` and restarts the streak; rejecting only restarts the streak. Nothing else changes the policy. `plan_approval`, `integration` and `policy_upgrade` (the human-only kinds, see `docs/workspace-watcher.md`) never get a metacard and are stripped from `autoDecideKinds` on read.
- **Automatic decisions.** `canAutoDecide` requires a promoted kind, server-classified `low` risk and `reversible`, a recommended low/reversible option, and no hard exception. The decision is stored with `decidedBy.kind = auto` and `undoUntil`; it is listed in `GET /api/decisions/history` and `POST /api/decisions/:id/undo` (human session only) reopens the card as pending inside the window, keeping the automatic choice in `undoneAuto`. Undo does not run a compensating effect: only reversible kinds are eligible, and their producers must react to the reopened card. With the current registry table no kind is low-risk and reversible, so no card is auto-decided yet.
- **Hard exceptions** are never automated, whatever the policy: a new dependency in `package.json`, secrets/auth, push or merge to the main branch, data deletion and payments (text match over title, summary, options and evidence, plus explicit `hardExceptions` tags from the producer).
- **Anti-reflex.** At most `dailyGestureLimit` gesture decisions per UTC day (then the API answers 429 `GESTURE_LIMIT` and the UI shows buttons only). Every `controlEvery`-th human decision is a control card: no gestures, and the request needs `detailsOpened: true` (400 `DETAILS_REQUIRED` otherwise). `GET /api/decisions` returns `autonomy: {gesturesLeft, nextIsControl}`.
- **Metrics.** `GET /api/decisions/metrics` returns `metrics` (`medianTimeToDecisionMs`, `recommendationAgreement`, `cardsPerDay` for the last 7 UTC days) and per-kind `stats`; the Decisions panel shows them above the history.

## Closing plan questions on approval

All plan approval writes (Todo PATCH, external operator `operator_plan_approve`
and the `plan_approval` card) run `afterTodoPlanWrite`, which calls
`closeApprovedPlanDecisions`. It closes pending **plan-bound** cards in the
approved subtree. A card is plan-bound (`isPlanBoundDecision` in
`lib/decisions/decision-explain.js`) when it is:

- kind `plan_approval`;
- `needs_human` with an exact `plan_approval:<subjectTodoId>` blocker key;
- `needs_human` recorded with `relations.planUnapprovedAtCreation: true`.
  `createWatcherHumanDecision` records this flag on every Watcher card: `true`
  when every related todo still had a closed plan gate
  (`resolveTodoPlanGateApproval`) at creation, `false` otherwise;
- a legacy `needs_human` card without that flag whose origin cycle was a
  plan-only Watcher cycle (`cycleChats[].mode === "plan"` or an active
  `planOnly` cycle).

The card is closed only when every related todo now has an open gate and every
gated todo was approved strictly after the card's `createdAt` (feedback
descendants still need their own approval; with the gate disabled, the chain
approval written after the card counts). The pending/revision CAS sets
`staleReason: "plan_approved"` and `archivedBy: { kind: "plan-approval" }`; a
lost CAS or missing card is a no-op. When at least one card was archived, the
helper nudges the Watcher (`scheduleWorkspaceWatcherAutopilot`) so the leaf is
claimed on the next tick. The approving card itself is already `deciding` and
completes as `decided`.

The same predicate is the `plan_approved` freshness reason, so the periodic
`decision_stale_archive` worker archives such a card (`archivedBy: {
kind: "periodic-worker" }`) when an approval bypassed the helper. Cards raised
at or after approval (`planUnapprovedAtCreation: false`, e.g. a later
`fix_base:*` question), legacy cards from other origins, cards of other todos
and deciding cards remain untouched. Closed questions disappear from
`todo_show.pending_decision` and the next Watcher selection.

When every startable candidate waits for plan approval but a ready leaf with an
already open plan gate is held by an open card, the Watcher decision reports
`reason: "awaiting_human_decision"` with `pendingDecisionId` and a rejection
entry carrying `pending_decision`, instead of `awaiting_plan_approval`.

Waiting for approval in a plan-only cycle uses the Todo widget. The server stores
an incorrectly reported `needs_human`/`plan_approval:*` wait without creating a
card and returns `plan_wait_is_not_a_decision`.
