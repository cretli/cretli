# TODO Integration Evidence Contract

Status: implementation contract. This document separates programming progress,
review and evidence that task changes are present in a target branch. It extends
the worktree integration flow; it does not create a second stored task status.

Related contract: [TODO Worktree Execution Contract](todo-worktree-contract.md).

## 1. Stored state and read labels

`status` remains `idea | ready | doing | done | deferred`. The existing
`integration.state` remains `ready | integrated | rejected`. The UI and APIs
derive an integration summary from those fields and the evidence object; there
is no persisted `integrationStatus` field. A missing integration object means
there is no integration evidence, including on legacy `project` todos.

The summary labels are:

| Stored state / evidence | Summary label | Detail |
| --- | --- | --- |
| Missing or invalid evidence, any TODO status | Unconfirmed | No current target-branch proof. `done` and review PASS do not change this. |
| `ready`, no valid target proof | Awaiting integration | A worktree result is ready for a human decision. |
| `ready` plus `appliedAt`, no valid target proof | Awaiting integration | Applied to the working directory at `appliedAt`; this is not a target-branch commit. |
| `integrated` with current target proof | Integrated | Show target branch, target commit, confirmation time and source. |
| `integrated` without target proof (legacy) | Unconfirmed | Show “Previously confirmed manually; target branch evidence unavailable”. Preserve the stored state for compatibility; do not backfill. |
| `rejected` | Unconfirmed | Preserve “Rejected”, reason and source result details. Rejection is not integration. |
| Conflict marker or failed apply | Unconfirmed | Preserve “Conflict”, affected paths and failure detail. |
| Explicit `done` + `changeScope=none` record tied to current material | Unconfirmed | Show “No code changes” and the human reason; this leaf is excluded from the parent's required code-change count. |

For `idea`, `ready` and `doing`, an absent integration field never suggests
that programming is complete. Review remains an independent read model and is
never converted into integration evidence.

## 2. Evidence schema and target verification

The existing `integration` object may carry `evidence` with bounded fields:

| Field | Meaning |
| --- | --- |
| `targetBranch` | Explicit branch selected as the integration destination. |
| `targetCommit` | Full commit SHA observed at confirmation. |
| `sourceCommit` | Commit containing the task result before integration, when available. |
| `materialRevision` | Revision/fingerprint of the task material being confirmed. |
| `cycleId` | Execution cycle or generation associated with that material, when available. |
| `source` | Confirmation source, such as `human_project`, `human_worktree`, or `human_legacy`. |
| `confirmedAt` | Timestamp of the explicit confirmation. |
| `confirmedBy` | Authenticated actor identifier, when available. |
| `changeRef` | Human supplied reference that ties the destination changes to this TODO and its material. |
| `verification` | Method and result of checking the target commit against the named branch. |

`targetBranch` and `targetCommit` are distinct from `integration.branch`, which
continues to identify a worktree's source branch. A valid proof is bound to the
TODO id, current execution/material generation, target branch, target commit,
and `changeRef`. The `changeRef` must identify the task's actual change material
(for example, an execution result/patch fingerprint or source commit) and the
operator must explicitly attest that the target commit contains that material.
The server verifies that the full target commit exists and is reachable from the
named target branch at confirmation time. An ancestry check alone, a file list,
a clean Git tree, `done`, or review PASS is not a task-to-change link and cannot
create proof.

This supports ordinary merge, squash and cherry-pick: the operator links the
task material to the resulting destination commit even when commit identities
differ. The attestation is explicit because Git cannot infer semantic
equivalence for arbitrary task changes. If a later commit reverts the task
changes, the evidence must be invalidated or explicitly marked reverted; a
historical target commit being an ancestor is not sufficient to claim the
changes remain present.

The `project` mode uses the same proof without requiring a synthetic merge. It
requires an explicit task-material reference and verified target branch/commit.
The `worktree` mode can use its frozen result (`cycleId`, material revision and
patch fingerprint) as the task-material reference. `appliedAt` only records
working-directory application and is never target proof.

### One-click confirmation

The UI action "Record target evidence" sends `proof: { simple: true }`. The
server then derives the proof itself: `targetBranch` is the workspace's current
local branch, `targetCommit` and `sourceCommit` are its `HEAD`, the material
revision is the stored one (or `HEAD`), and the click is the explicit
attestation. The derived proof goes through the same strict verification as a
typed one, so a detached `HEAD` is refused (`target_ref_missing`). The scope is
`tree` when the node has children, otherwise `task`. The explicit fields
(`targetBranch`, `targetCommit`, `changeRef`, ...) remain available through the
REST/MCP API for merge or cherry-pick flows where the destination differs from
the current branch.

### MCP

The `todo_integration` MCP tool exposes the evidence-only actions `confirm`
(same `proof` fields as REST, including `simple`), `invalidate`, `no_code` and
`reject`, plus `prepare`: the same lock-guarded `prepareManualTodoIntegration`
as REST `action: prepare`, which only builds the worktree result patch so the
todo reaches `awaiting` (it touches neither the project folder nor git history;
`expected_updated_at` must match the current todo; `no_worktree` means the todo
ran in the project folder and has nothing to prepare). The per-todo "do
everything" orchestrator uses it for its prepare-only integration step. The tool
never applies or merges a worktree. `confirm` is the same
explicit human attestation as in the UI, so an agent may call it only when the
operator asked for it and the change was verified in the target branch.

Bulk settle: instead of `todo_id`, `todo_ids` (1 to 50 ids or prefixes) with
action `no_code` (one shared `reason`) or `confirm` (one shared `proof`) applies
the action to each id independently, sequentially and through the same service
call as a single `todo_integration` (integration lock, CAS, stored trace). One
refusal never stops the others; the result lists `{ todo_id, ok, reason,
message, current_updated_at? }` per id plus `ok_count` / `failed_count`. The CAS
revision of an id is `expected_updated_at_by_id[id]` when given (for example the
`updated_at` values of one `todo_list` page), otherwise the revision read for
that id during the call. The operator twin is `operator_todo_integrated` with
`todo_ids` and `action: confirm | no_code` (see `docs/mcp/SETUP.md`).

Target of an attestation: integration of a node that sits under an ancestor with
a live worktree is normally recorded on that ancestor (the worktree owner). While
that owner is still open (not `done`, a tree in progress), `no_code` and an
explicit `confirm` proof (full SHAs + `change_ref` + `change_attested`, or
`proof.commit`) for a `done` node apply to the node itself: its own result is
not the open tree's (a feedback report implemented by a follow-up leaf elsewhere,
a stage without code). The one-click `proof.simple` keeps the owner target and
its guard that the owner worktree `HEAD` is on the branch, so it refuses with
`target_commit_not_on_branch` (detail: the owner id) instead of attesting a tree
whose result still sits in its worktree.

`HEAD` reachability alone does not cover a worktree whose result is still
uncommitted (its `HEAD` is the base). `proof.simple` therefore also compares
every uncommitted or untracked path of the live worktree with the target commit
and refuses with `worktree_changes_not_integrated` (detail: the first paths)
until those files are in `HEAD`; integrate the worktree first. A file that is
not identical still counts as landed when a three-way merge (base: worktree
`HEAD`) of the worktree change into the target version is clean and adds
nothing, which is the case after newer commits changed other parts of that
file. A conflict, a new file, a binary file or a symlink that differs stays
pending. A Git failure
during the check (timeout, lock, crash) answers `git_unavailable` (REST 503),
never `target_commit_not_on_branch`, which is reserved for Git's own "not an
ancestor" answer.

### Target repository in a multi-folder workspace

A todo is stored under one folder (its storage folder), but its code may live in
another Git repository of the same workspace (a `.code-workspace` file with
several folders). `confirm` verifies Git in the storage folder unless the
caller names the repository:

- `repo_folder` (MCP top-level or `proof.repo_folder`; REST `repoFolder`): an
  absolute path or a folder name (the `.code-workspace` `name`, else the folder
  basename). It must resolve exactly to a folder of the caller's workspace: the
  storage folder, the folders of the workspace file named by the chat/request
  scope (`workspaceFile` / `workspaceId`), or the sidebar folders of that
  registered workspace; without a named workspace (the operator client) the
  single registered workspace holding the storage folder is used. A parent,
  subdirectory, `..` path or symlink leading elsewhere is refused
  (`repo_folder_not_in_workspace`, `repo_folder_invalid`; a name shared by two
  folders is `repo_folder_ambiguous`; a non-Git folder is `repo_not_git`). There
  is no fallback to the storage repository.
- `proof.simple` then reads branch and `HEAD` of that repository;
  `proof.commit` and the explicit proof verify `git branch --contains` /
  `merge-base --is-ancestor` there. Squash and cherry-pick rules are unchanged.
- `proofs: [{ repo_folder, ...proof }]` (1 to 8 entries, instead of `proof`)
  attests work spanning several repositories. Each entry is verified in its own
  repository; a repository named twice is `repo_proof_duplicate`. Every entry
  must pass before the single CAS write; one failure writes nothing.
- Refusals of a repository-scoped confirm carry `detail` naming the repository
  (`repo "engine" (proofs[1])`) and `repoFolder` (REST/in-process result).
- A live worktree of the todo is bound to the entry of its own repository (same
  Git common dir); the other entries are separate operator attestations. When
  no entry belongs to the worktree's repository the confirm is refused
  (`repository_mismatch`).
- The bulk form (`todo_ids`) shares `repo_folder` / `proofs` with every id, and
  `operator_todo_integrated` accepts `repo_folder` with `commit` or
  `proofs: [{ repo_folder, commit }]`.

The evidence of a repository-scoped confirm keeps the primary (first) entry in
the usual top-level fields and adds `repositories: [{ folder, path, name, id,
targetBranch, targetCommit, sourceCommit, changeRef, verification,
branchVerified }]`. `folder` is the workspace folder label, `path` is relative
to the workspace file directory (or the storage folder), `name` is the
repository top-level basename and `id` is a short SHA-256 of the Git common
dir (a linked worktree shares it). No absolute path is stored. The identity is
computed by the server, never taken from the client. A malformed
`repositories` list makes the evidence stale. A confirm without a selector
stores no `repositories` field (legacy shape), and legacy evidence stays
readable as before.

## 3. Freshness and transitions

Evidence is current only while its task material/generation and target identity
match the current integration record. A new implementation cycle, changed
material revision, changed target branch or explicit revert invalidates current
confirmation. A title-only edit, unrelated TODO metadata change or unrelated
later branch commit does not. CAS on the TODO revision protects confirmation
from races; callers must refresh on conflict.

Transitions preserve current behavior unless explicitly extended here:

- Prepare keeps `integration.state=ready`; it does not confirm target presence.
- Apply records `appliedAt` and working-directory application only.
- Confirming a target proof stores evidence and sets `integration.state=integrated`.
- Reject stores the rejection and reason, preserves worktree changes, and does
  not create proof.
- `action=invalidate` removes current proof after an explicit report that a
  later target commit reverted the task changes; it keeps the historical
  integration state and reason while the derived summary returns to unconfirmed.
- `action=no-code` records a human reason on a `done` TODO when the task produced
  no code changes. This classification is tied to the current material
  fingerprint, is displayed as an unconfirmed no-code detail, and excludes that
  leaf from the parent's required code-change denominator. A new material
  revision makes the classification stale.
- `patch_invalid` and `integration_conflict` remain visible failure details and
  never create proof.
- Automatic integration is OFF by default (`policy.autoIntegrate=false`). Only
  explicit per-workspace opt-in authorizes the server to create local commits
  after an independently verified review PASS. Push, merge, rebase, reset,
  cherry-pick and deployment remain prohibited for this worker.
- The worker reads the immutable result from `record.results[cycleId]`; the TODO
  stores only its normalized integration pointer. Patch path, hash and base
  must match the registry. Conflicts are detected in a temporary index before
  any working-directory changes. Generated size/type baselines are excluded
  from the patch and recomputed in the disposable candidate checkout.
- Affected tests run on the candidate; a failure that also occurs on the clean
  target HEAD is a baseline failure. Type errors may move within the leaf only
  when their total does not grow and no path outside the leaf grows. Strict
  typecheck, size ratchet and eslint failures block publication.
- Optional post-integration step (Watcher policy `integration`, off by
  default; see docs/workspace-watcher.md "Post-integration step"): workspace
  `generatedPaths` are dropped from the patch before it is applied (one matcher
  shared with the post-step filter, so a conflict only in a generated file
  does not refuse); after the
  gates a changelog fragment is merged into the changelog and
  `postIntegrateCommand` runs in the candidate. Their changes enter the commit
  only inside `generatedPaths`; anything else refuses with
  `post_integrate_command_unexpected_change`, a failing command with
  `post_integrate_command_failed`. A configured `commitMessage.template`
  replaces the `Auto integrate TODO <id>` subject and adds a `Cretli-Todo: <id>`
  trailer; without it the message is unchanged.
- A successful worker commits only the leaf paths, regenerated baselines and
  post-step generated files, preserving unrelated staged and unstaged files. Dirty paths in that scope
  cause refusal. Target ref publication uses the previous HEAD as a CAS guard.
  The worker confirms the resulting commit through the existing proof verifier
  with source `auto_integrator`, patch hash and cycle id, setting `integrated`
  and `done` only after verification.
- A failure before publication appends a correction note and patch path, then
  rejects the result back to `ready`, preserving the worktree. A rejection
  failure is reported separately from the original integration failure. A
  published commit whose confirmation failed must not enter the fix queue.
- The persisted ready queue is scanned on each autopilot tick. Durable bounded
  audit entries record attempts, reasons and commits. A publication journal is
  saved before updating the target ref; a restarted worker can finish proof
  confirmation for that exact cycle and patch without another commit. `autoIntegrateMaxPerHour`
  defaults to 10 attempts; `autoIntegrateMaxFailures` stops after 3 consecutive
  failures. Pausing the workspace suspends automatic integration.
- Two user-started chats retain their explicit integration flow: git-level
  worktree merge and **Integrate with workspace (agent)**. Neither pushes.

### Agent integration procedures (`cretli-integrate`)

The prompts of the user-started flows (`buildSmartMergeRequest`,
`buildGitBranchMergePrompt`, `buildVerifyIntegrationRequest`) and of the bulk
batch name a mode of the skill `cretli-integrate`. Its `SKILL.md` is a short
entry; each mode has its own reference under `references/`:

| Mode | Reference | Who records the proof |
| --- | --- | --- |
| `smart-merge` | `smart-merge.md` | the agent: commit of the scoped task paths, `smart_merge_report`, then `todo_integration` `confirm` with `proof.simple` |
| `git-branch` | `git-branch.md` | the server: after a `merged` report it checks in Git that the branch moved past its base, the worktree has nothing uncommitted and the branch tip is an ancestor of the target tip, then confirms itself |
| `verify` | `verify.md` | the agent: `confirm` when the change is in HEAD, `no_code` with a reason otherwise |
| batch | `batch.md` | per entry, as above; the agent reports each entry with `integrate_next` |

Shared rules live in `common-rules.md`: the authorization scope is the scope
file (`files[].path` and `files[].oldPath`), trusted only while its
`patchSha256` equals the SHA-256 of the prepared patch; the agent commits only
task paths that are clean in the main folder (`git commit -- <paths>`), and it
stops and reports when a task path has staged, unstaged or untracked foreign
content, or a merge or rebase is in progress (it never merges a mixed file
itself; other people's staged files and changes in other files are not
touched). A patch that does not apply to `HEAD` on clean task paths is merged
three-way (`git apply --3way`, base / worktree result / `HEAD`) and resolved by
intent; markers or unmerged entries are never committed, and a stop mid-way
leaves them in place with no destructive cleanup. Without a trusted patch
`smart-merge` derives the scope from the live worktree, under the same rules;
the
outcome is reported while the todo still awaits integration, before any
confirm; the proof is the change in `HEAD` of the checked-out branch, or a
justified `no_code`; ambiguity ends in a report, not a guess. `limits.md`
describes what the automatic integrator, leaf checkpoints and tree
integration do and do not cover. These flows commit only under the user's
explicit start; none of them pushes.

`tests/worktree-merge.test.js` and `tests/auto-integrator.test.js` run these
rules against temporary Git repositories; `tests/skills-contract.test.js`
checks that the codes the skill names exist in the server.

## 4. Tree aggregation

Each node reports its own proof independently. A parent/container is:

| Descendant evidence | Parent summary |
| --- | --- |
| Current proof explicitly covers the whole tree for one target | Integrated |
| Every required code-changing leaf has current proof for the same target | Integrated |
| Some required leaves have proof and others do not | Partially integrated (`confirmed/required`) |
| No required leaf has proof | Unconfirmed or awaiting integration if a result is ready |
| Any required leaf is rejected or conflicted | Preserve that condition in details and counts; do not hide it behind a full-integrated label |

"The same target" compares the branch for a legacy proof and the sorted set of
(repository `id`, branch) pairs for a repository-scoped proof: `main` in two
independent repositories is not one target, a legacy proof never matches a
repository-scoped one, and different repository sets read `partial`. Followers
(below) use the same comparison.

Leaves explicitly marked by a human as requiring no code change are excluded
from the required code-change denominator but remain counted in tree details;
the mark is tied to the current material fingerprint and requires a reason. A
container whose every leaf is such a no-code result reads `no_code_changes`.

A container never matches the `unconfirmed` filter on its own: its state follows
its children, which are listed themselves (the Todo panel still shows it as the
ancestor of a matching child). It still matches `partial`, `awaiting`,
`rejected`, `conflict`, `integrated` and `no_code_changes`.

### Integrated via follow-ups

A `done` todo that is the `sourceTodoId` of follow-up todos (typically a
feedback report whose change a Watcher leaf implemented) reads `integrated` with
`integratedVia: [<follower ids>]` when at least one follower is integrated and
every follower that carries code is integrated (no-code followers do not count).
The derivation happens at read time only; the source keeps its stored record and
no evidence of its own (`hasCurrentEvidence: false`, `targetBranch` is the
followers' common branch). It never applies to an open source or one whose own
result awaits integration, was rejected or conflicts. Chains (a follower that is
itself settled via its followers) and follower containers (by their aggregate)
count, and a leaf settled this way counts for its ancestors' aggregate.
`done` children do not prove their parent's integration. Proof for one destination
does not aggregate with proof for another destination. Sequential sibling
blocking continues to use the existing TODO status contract and is not changed
by this read aggregation.

## 5. API and UI read model

REST Todo lists, cards, filters and MCP `todo_list`/`todo_show` consume the same
server-computed integration summary, including project-mode todos. The UI shows
execution status, review state and integration summary separately. The filter
offers All, Unconfirmed, Awaiting integration and Integrated, and its search
surface keeps partial, rejected and conflict records discoverable.

A repository-scoped proof adds `repositories` (folder, path, name, id,
targetBranch, targetCommit) and `repoFolder` (comma-separated folder labels) to
the summary; with several repositories the top-level `targetBranch`,
`targetCommit` and `sourceCommit` are empty instead of picking one. MCP
`todo_show` prints `repos=<folder>:<branch>@<commit>`, `todo_list` rows carry
`integration_repo_folder` and the text line `[integration integrated in
<folder>]`; the Todo card integration line lists each repository with branch
and commit. The lean REST list keeps only `state`/`detail`; `GET
/api/todos/:id` carries the full summary.

The worktree execution, recovery, watcher claim, and sequential dependency
guards in [todo-worktree-contract.md](todo-worktree-contract.md) remain binding.

## 6. Bulk integrate (`lib/integrate-batch.js`)

One agent chat integrates several todos strictly one after another, each on top
of the already integrated HEAD. The server owns the queue (store:
`data/integrate-batches.json`, batches plus one lock record per workspace).
Nothing in a batch pushes, commits on the server's behalf, kills a run or
discards worktree changes.

### Eligibility

`resolveBatchEntry` is the single resolver for create, dispatch and the
read-only `batchEligibility { mode, reason }` field of every todo in the list
payload. Any node resolves to the nearest ancestor owning a live worktree
(`readIntegrationTarget`); duplicates and parent/child selections of one target
collapse to the first entry (`aliased:<targetId>`).

| mode | condition |
| --- | --- |
| `smart-merge` | live worktree, target awaiting integration, not `smart_merge_running` |
| `verify` | `done`, no live worktree, not integrated / no-code |
| `none` | reason: `not_found`, `not_eligible`, `already_integrated`, `busy`, `locked`, `descendants_awaiting` |

`descendants_awaiting`: a finished parent whose subtree still has a live, not
integrated worktree is not verified — its code is in those worktrees, not in
HEAD. `buildVerifyIntegrationRequest` refuses the same case (single verify flow),
and the row menu hides verify / confirm for it.

**Subtree batch.** `createIntegrateBatch({ rootId })` (REST body `rootId`, the
row-menu action "Integrate subtree with agent", the operator tool
`operator_integrate_tree`) queues the eligible leaves below `rootId` in tree
order (depth first, `siblingIndex`). Leaves that resolve to `none` are left out
instead of being listed as skipped; a root without eligible leaves is `empty`.

The order is the order the client sent; the server validates and dedupes but
never reorders. A todo that changed since the click is skipped at dispatch.

### Entry states and the outcome protocol

`queued | running | awaiting_confirmation | merged | verified | failed |
skipped | cancelled`. At most one entry is open. The entry's real prompt is built
by the existing smart-merge / verify builders only when it is that entry's turn.

The MCP tool `integrate_next` (preferred; arguments `batch_id`, `epoch`,
`token`, and for a report `entry_id`, `attempt`, `outcome`, `summary`) and its
fallback `POST /api/integrate-batch/next` (public path, capability secret in the
body) share one handler: without `entryId` it returns the current or next entry;
with `{ entryId, attempt, outcome }` it reports the entry and returns the
following one. The MCP tool also requires the batch to belong to the caller's
workspace (otherwise `not_found`); errors are MCP tool errors with the same codes
(`invalid_token`, `stale_epoch`, `stale_attempt`, ...). The mode rules are sent
once, in the entry's `rules` field, not appended to its prompt. Answers
carry an `action`: `entry`, `pending_confirm`, `resolved` (idempotent replay of a
finished entry, no advance) or `stop` (`cancelled | paused | completed`).

- A report of `merged | verified | no_code` is accepted only when the target todo
  reads confirmed (`integrated` or `no_code_changes`); `rejected` never counts.
  Otherwise the answer is `pending_confirm`; the third consecutive one fails the
  entry as `unconfirmed`.
- Smart-merge entries follow `fenced report -> confirm -> next` (report via MCP `smart_merge_report`, curl only as fallback); verify
  entries follow `confirm or no-code -> next` and have no legacy report. The
  legacy `smart-merge-report-from-agent` call never advances the batch; a valid
  `merged` only moves the entry to `awaiting_confirmation`.
- No-code guard: `no_code` is accepted for a verify entry, or a smart-merge entry
  whose prepared result has no changed files; otherwise the entry fails as
  `no_code_with_changes`. The guard classifies after the fact: the stored
  `no_code_changes` state is not rewritten and is left for the human.

### Capability and trust model

Per epoch the server generates a random secret and stores only its hash; the
secret is in the wrapper prompt. `next` validates it even for loopback callers
(401); an old epoch answers 409 `stale_epoch`. The per-entry callback of a
smart-merge entry additionally carries `{ batchId, entryId, attempt, epoch,
token }`; a legacy report for a todo of an open entry without matching context,
or from an old attempt/epoch, is rejected with 409 `batch_context_invalid` and
changes nothing, including the heartbeat. Confirmation is an agent attestation
recorded against the current HEAD and no-code is not git-checked; the batch
trusts them exactly as the single flow does. Both are lock-guarded like the other
writers (see Workspace lock): only the batch chat that owns the lock may confirm
or record no-code through MCP. Only a recorded liveness override
can leave an old agent running; the entry is then flagged `override`.

### Workspace lock

One record per workspace `{ owner: 'batch' | 'single', batchId?, todoId, chatId,
since }`. Taken by batch create and by single smart-merge / verify / git-branch
merge; refused with 409 `integration_locked` at `POST /api/todos/:id/smart-merge`,
`.../verify-integration`, `.../integration` (prepare, merge, apply),
`POST /api/worktrees/:todoId/merge|reject|cleanup`. The Watcher cycle close is
deliberately not gated (it only writes worktree records and patches). A `single`
lock is released by a failed lib report / confirm / no-code / reject /
invalidate, lazily when its chat is confirmed idle (after a 60 s grace), or by
`POST /api/integration-lock/clear`; a `batch` lock only by a terminal batch
state. A `merged` report keeps the lock: the confirm that follows releases it,
so another flow (e.g. a batch) cannot start in the window between the report and
the attestation.

#### Confirm and no-code writers

`confirm` and `no-code` write integration evidence only (never the working tree)
but are serialised by the same lock as the other writers:
`confirmWorkspaceTodoIntegration` and `markTodoIntegrationNoCode` call
`refuseWhenIntegrationLockedForWriter` first and answer
`{ ok: false, reason: 'integration_locked', lock }` like reject / invalidate.
Allowed writers are the todo owning a `single` lock (or the todo its tree
resolves to) and the chat bound to a `batch` lock, i.e. the batch agent that the
MCP call identifies as `callerChatId`; a caller with no chat id is refused while
a batch owns the lock. With no lock nothing is refused.

The human UI attestation is the one exemption: the REST route
`POST /api/todos/:id/integration` passes `humanAttested: true` for `confirm` and
`no-code` only (not for reject / invalidate), so the operator's click keeps
working while an agent flow owns the lock. The MCP path
(`recordTodoIntegration`) never sets it, so a non-owning agent is refused
instead of silently writing evidence.

### Liveness, recovery and boundary

`stalled` needs a stale heartbeat AND positive idle evidence from
`probeChatRunLiveness` (`known && !busy`); every other result, including a
restart, is unknown and keeps the lock. Resume and abandon need idle evidence or
`forceLiveness`, which is recorded on the batch. Resume rotates the epoch first,
clears the running marker, re-reads the open entry (already confirmed -> done,
else re-queued) and returns a new wrapper prompt for a new chat. Cancel ends the
queue; a running entry keeps the lock until it reports or the batch is abandoned.

After a failed or unconfirmed entry the batch continues only from a safe
boundary (`lib/integrate-batch-boundary.js`): nothing unmerged, no merge /
rebase / cherry-pick / revert in progress, and the dirty-path fingerprint map
equal to the snapshot taken at dispatch. Otherwise the batch is `paused`; resume
re-checks and takes `entryAction: retry | skip`. Sequential siblings of a failed
entry are skipped `blocked_by:<entryId>`.

### Bulk integrate: fix-round additions

- **Structural boundary everywhere.** Before any entry is built — batch create,
  every dispatch (including the first) and every resume from `paused`,
  `stalled` or a forced `running` takeover — the workspace must have no
  unmerged paths and no merge / rebase / cherry-pick / revert in progress.
  Create and resume answer `boundary_unsafe`; a dispatch pauses the batch with
  `pausedReason: boundary_unsafe:<reasons>`. Dirty-path drift is additionally
  compared only for a batch paused after a failed entry.
- **`single` lock lifetime.** Released by a failed report, confirm, no-code,
  reject, invalidate, a failed chat start (together with the `smart_merge_running`
  marker) and confirmed-idle evidence. A `merged` report keeps the lock until the
  confirm releases it. A `single` lock that never got a chat is
  reclaimable after 10 minutes. A lock whose chat liveness is unknown (e.g.
  after a restart) or busy never expires: only positive idle evidence or the
  explicit clear frees it.
- **Gated actions.** `reject`, `invalidate`, `confirm` and `no-code` on
  `/api/todos/:id/integration` answer 409 `integration_locked` while another
  flow owns the lock; the todo that owns a `single` lock may still use them
  (which releases it). The human REST `confirm` / `no-code` attestation is
  exempt. The watcher cycle close ignores the lock entirely (see below).
- **Guard scope.** The lock guard compares the todo id (and, for the `batch`
  lock, the bound chat); for a `single` lock it does not check the calling chat,
  so any caller acting on the covered todo passes. This matches the REST
  behavior and is intentional.
- **Resume.** The agent chat is created before the epoch rotates; a chat that
  cannot be created answers `chat_unavailable` and leaves the batch unchanged.
  A repeated report of a settled entry answers `action: "resolved"` (documented
  in the wrapper prompt). A verify entry reporting `no_code` fails with
  `no_code_not_recorded` unless the no-code review was recorded.

### Lock handling at the edges (bulk integrate)

- The watcher cycle close neither consults nor is gated by the lock (there is no
  skip-write logic): a cycle that closes as success while a batch or single flow
  holds the lock still records its worktree result as usual and the leaf stays
  `doing`, awaiting integration (it only writes worktree records and patches, never
  the main workspace). The integration itself stays serialised by the lock. Rarely,
  a close on a todo being smart-merged may rewrite its `integration` data (clearing
  the advisory `smart_merge_running` marker); awaiting-integration todos stay `doing`
  and are not claimed again, so this is unlikely.
- `reject` / `invalidate` / `confirm` / `no-code` are guarded in library code
  (`refuseWhenIntegrationLockedForWriter`), so REST and MCP share the check.
  Allowed writers: the todo owning a `single` lock and the chat bound to the
  `batch` lock (the batch agent). The REST `confirm` / `no-code` human
  attestation is exempt (`humanAttested: true`); the MCP path never sets it.

# Verified-by commit metadata

Leaf checkpoint and automatic integration commits carry `Verified-by: e2e|unit|none` (and optional `Verified-ids:`) from the latest implement/fix verification result. Tree merges and voice commits are outside this trailer path; see [verified-by.md](verified-by.md).
