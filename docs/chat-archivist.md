# Completion archivist

Settings → Chat and agents → Archiving contains a completion assessment panel.
Load the report, assess a candidate, then choose **Archive family** for an
assessment marked completed. Assessment alone never archives or resumes a chat.
## Automatic local assessment

Enable both automatic archiving and local AI in the Archiving tab. With
`chatAutoArchive.localAI` enabled, the HTTP server checks at most one eligible
chat per minute using local Ollama (`qwen3:8b`). The legacy idle worker
skips this mode. Technical retention remains independent. Provider failure
leaves chats open and never routes automatic requests to another provider.

Automatic assessment starts with individual chats that have no live descendants.
A finished subchat can be archived while its parent is still working. Delegated
runs require a completed, slot-free newest job. Their report usually arrives through
the `delegation_reply` tool, not as assistant text. When the only user messages are
kickoff prompts posted by the delegation service (`origin.kind: "delegation"`), the
accepted final report is the evidence and the prompt names its citation. Any
message typed by a person, or activity more than ten minutes after acceptance,
disables this path. Human chats never get a citation hint: in a comparison on real chats
it made the local model close unfinished conversations.
A parent becomes eligible after its last live child is archived, even when the
tree has more than ten members. Archive and undo preserve earlier child archives.
A changed subtree invalidates the write.

The configured idle period, postponements, unread preference and family gates
apply. Favorites and pending chat decisions are protected. The model sees
linked task status, including tasks created by this chat. An open task blocks
archiving unless another existing, unarchived chat in the same workspace
outside the family owns the task in progress. Automatic closure requires a
completed verdict citing each final assistant response and an unchanged
snapshot. Unfinished work is checked again after seven days or a chat update.
The last user message and the last message may carry 8,000 characters instead of
3,000. `EVIDENCE_RULES` versions these rules: every undecided
(`pending`) result from an older version is assessed once more. A keep decision is not.

Local assessment compares the latest user request with subsequent task updates.
A completed task can supersede an earlier plan request for the same work.
Optional commit offers alone do not establish unfinished work. A conflicting
model verdict goes to review. A live todo card in the last exchange is checked
against its referenced tasks, including references outside the direct chat
links. Missing cards, unresolved choices and recognized requests to restart
or deploy require human review. A task or card change invalidates an old
archive assessment. Once an hour has elapsed the sweep can recheck one saved
snapshot per tick and reconsider changes without a new message in the source
chat. The keep action suppresses this recheck.

Uncertain results appear in Archiving and above the chat composer. A daily
notification links to the queue. Keeping a chat suppresses repeat questions
until its update timestamp changes. Archiving preserves the conversation
and its branches and rechecks the assessed snapshot. Pending decisions and
skip markers persist in `chat-archivist.json.reviews.json` independently of
journal rotation. Session routes are `GET /api/chat-archivist/pending` and
`POST /api/chat-archivist/decide` with `assessmentId` and `choice` (keep or archive).

## Manual assessment

Candidates are unarchived conversations idle for at least seven days by default.
The report lists up to 100 oldest candidates across workspaces. Each assessment
checks the entire fork family with the shared archive policy, recovery registry,
delegation state, favorites and open TODO links in each member's own workspace.
Pinned, active, unreadable, oversized or partly archived families are refused.
Families are limited to ten chats.

One separate model request receives up to 20 recent user/assistant text records
per member, clipped to 3,000 characters per record, within a total 24,000-character
transcript budget. Tools, images and thinking are not sent. This is an excerpt,
not the complete conversation. The result is an advisory judgment about recorded
completion, not independent verification of repository state or task correctness.
Missing context must result in uncertainty. Unsupported history formats remain
uncertain rather than authorizing an archive.

The request reuses the configured auto-title HTTP provider/model. The Archiving
settings tab exposes the shared provider/model controls and a connection test.
Changes also affect automatic titles; API keys stay in the provider settings.
Automatic selection skips subscription agents and chooses the first available
HTTP provider. An explicitly selected subscription provider must be changed
manually. The unavailable-provider dialog links directly to Archiving settings. It consumes
that provider's quota, has a 90-second timeout and a 1,000-token output cap.
Subscription agent adapters are excluded; no source session or child chat is
started. Provider failures or malformed answers result in uncertainty. Completion
requires valid assistant-event references for every family member. The provider
and model are retained with successful assessments.

`mode: "idle"` is the default and uses `idleDays * DAY`. On-demand
`mode: "manual"` uses the shared 15-minute `CHAT_ARCHIVE_GRACE_MS`; `mode: "immediate"`
uses a 0-ms grace window for explicit post-task wrap-up from the bottom action drawer,
in-chat auto-archive notice, or `archive` widget. All other family gates still apply.
Assessments retain `graceMs`, which subsequent archive operations reuse; older
assessments fall back to `idleDays * DAY`.

A refused fork family names the first failing gate, checked in this order:
`family_pinned` (operator or Watcher thread), `family_running` (a member is not
confirmed idle), `family_archived_member`, `family_recent` (with
`details.retryAfterMs` until the grace window ends), `family_too_large` (with
`details.count` and `details.max`, currently 10). Anything else stays
`family_blocked`, for example a delegation child that is not terminal. The route
returns `details` next to `code`. These refusals happen before any provider call,
so the UI keeps the menu item clickable and lets the server explain the gate.

A `needs_action` result includes up to five `openItems` with `title` (120
characters) and `detail` (600 characters). Invalid entries are discarded without
changing the verdict; other verdicts carry an empty list. `refSeq` points to the
last assistant record in the root chat excerpt, or its history `headSeq` when
there is no assistant record.

## Archive and restore

The operator explicitly approves each completed assessment, or a needs_action
assessment after selecting open items to create as TODOs. Assessments expire
after 24 hours for a first archive action and can be used once. Immediately
before archiving, the service rechecks eligibility and compares the family metadata and saved history with the
assessment snapshot. A changed conversation needs a new assessment. The existing
store archives the fork subtree in one operation and enforces its live-run guard.
These checks use the existing stores; they are not a transaction spanning history,
TODOs and delegations, which can change independently.

Restore checks that the recorded family still exists, remains archived under the
same archive timestamp and has no new descendants, then uses the existing subtree
restore operation. A family changed by other archive actions requires manual
inspection in the sidebar.

## Follow-up TODOs and recovery

`archive-with-followups` accepts nonempty `items: [{ index, title }]`, where
`index` selects an assessment open item and `title` is an editable nonempty title
of at most 120 characters. Indices must be unique. Only `needs_action` qualifies.
Validation and the unchanged snapshot are checked before the first write. The
service freezes the selected indices, titles and original details in a
`kind: "followups"` journal action, creates `idea` TODOs in the root workspace,
and then archives the family. TODO bodies contain the detail and a
`cretli-ref chat=<chatId> seq=<refSeq>` reference. They are not linked to the
source chat, so they do not block its archive through the open-TODO gate.

Pending or failed actions resume with the same frozen payload; a changed payload
returns `followups_payload_mismatch` (409). Retries do not expire after 24 hours.
Each created TODO ID is journaled separately and skipped on retry. The deterministic
key `archivist:<assessmentId>:<index>` covers the crash window between TODO creation
and journaling its ID, only while that key remains among the store's latest
4,000 workspace idempotency entries. This is the boundary of the replay guarantee.
An already archived action returns the same record. Recovery detects an already
archived family before snapshot validation and retains its members and archive
timestamp. Otherwise it rechecks the snapshot; a changed chat fails with
`chat_changed`. Created TODOs remain, and failure responses include the action
and its recorded `todoIds`.

Restore accepts both `archive` and `followups` records with identical family and
timestamp checks. Restoring a family leaves the created TODOs intact.

## Journal and API

`data/chat-archivist.json` stores the latest 500 assessments, archive attempts and
restores with timestamps, chat titles, member IDs and reasons. It does not store
the excerpts or credentials. An archive intent is persisted before the archive
write; an interrupted plain archive remains pending for manual inspection.
Follow-up actions support the recovery described above. Failed
archive writes are recorded. A JSON export includes the currently listed
candidates and retained journal entries. Existing archive mechanisms do not
write into this journal and older entries beyond the cap are not retained.

Routes require a signed-in application session; widgets and MCP integrations
are denied. The HTTP server owns the service and serializes its mutations.

- `GET /api/chat-archivist?idleDays=7`: candidates and journal; no model call.
- `POST /api/chat-archivist/assess` with `{ chatId, mode?, idleDays? }`: one assessment.
- `POST /api/chat-archivist/archive` with `{ assessmentId, confirm: true }`.
- `POST /api/chat-archivist/archive-with-followups` with `{ assessmentId, items: [{ index, title }], confirm: true }`.
- `POST /api/chat-archivist/restore` with `{ actionId }`.
