# Native subagents

A **native subagent** is an agent started and controlled by a harness itself (for example Claude's Agent/Task tool).
Cretli shows it read-only under the parent chat. It is a separate entity: it is **not** a `Chat` row and **not** a
delegation (delegated sub-chats keep their own group, actions and storage). This document covers the harness-agnostic
layer and the Claude/Codex adapters that implement the contract below.

## Identity

`workspace + parentChatId + harness + nativeSessionId + nativeAgentId` -> stable public id `nsa_<32 hex>`
(`nativeSubagentId`). A new native session never merges with earlier ids; two agents with identical text but
different ids never mix. `invocationId` (optionally `invocationSeq`) identifies one execution and is stored
separately, so a resume is a new invocation of the same subagent. `parentNativeAgentId` expresses nesting and
`toolCallAlias` (the parent's Agent/Task tool-call id) is only an alias, never the identity.

## Adapter contract (`lib/native-subagents/contract.js`)

`defineNativeSubagentAdapter({ harness, capabilities: { discovery, live, history, status }, readHistory? })`.
A declared `history` capability requires `readHistory(parentChat)`; unknown capability keys are rejected. Adapters
push normalized events through `service.ingest(parentChatId, events, scope)`:

| type | key fields |
| --- | --- |
| `discovered` | task, title, model, agentType, parentNativeAgentId, toolCallAlias |
| `status` | status (`unknown`, `running`, `waiting`, `completed`, `failed`, `stopped`), evidence (**required** for terminal states); observation loss may reset an unfinished run to `unknown` |
| `message` | role, nativeMessageId + blockIndex (or adapter `eventId`), text, `final`, `append` |
| `tool_call` / `tool_result` | nativeToolId, name/input, output/isError |
| `history_completeness` | completeness (`complete`, `partial`, `unavailable`), reason |

Rules: terminal state comes from harness evidence, never from the parent's answer ending. Block keys include
`invocationId` plus native message UUID/block index or tool id. Every append delta requires a stable `eventId`;
reusing an event id with different data is refused. Snapshot replay is identified within its native block and
invocation, including its final/stream mode; identical text from different native blocks never deduplicates.
Replaying the initial snapshot and a delta leaves the accumulated text intact. Final/history snapshots converge
on the same immutable `seq`; late stream data cannot overwrite a final block. The persisted input ledger survives
entry retention. A new invocation needs a monotonic `invocationSeq` to become current when an invocation already
exists; an unknown unsequenced invocation remains historical and cannot change the current status.

## Storage and lifecycle

All reads and mutations pass through `persist/chat-history-service.js` and the marker-selected history adapter.
The projection lives in the parent's **document metadata**, outside its event stream. Legacy history files preserve
this field when ordinary parent events append. Their native and ordinary mutations share a cross-process exclusive
instance lease from the maintenance coordinator; a live or unreadable owner fails closed (`LEASE_HELD`),
and the existing lease code recovers a dead owner. The legacy adapter checks the backend
marker, maintenance gate, restore pause and fence before a native write. Cutover remains the existing offline,
quiesced import; it preserves document extras without a separate native migration or backend switch.

SQLite mutations run in the existing coordinated worker and receipt transaction. The backend persists their
commands in the existing pending journal before dispatch. A commit failure never becomes an ACK; unresolved work
stays pending and is recovered before serving. The document metadata is included in the existing snapshot and
rollback export. Rollback reads work from that verified export and **every mutation is refused** with
`history_rollback_read_only`. A selected/unopened or damaged backend cannot silently fall back to JSON.

Per-subagent retention is 2000 entries, with `partial: retention` after trimming; input deduplication survives
trimming. The parent projection has explicit limits of 256 native entities and 64 MiB; exceeding a bound refuses
the write. Individual normalized fields and combined blocks stay below the existing 3 MiB large-record cap.
Large events use the existing history fragment codec/staging and finalize the projection in one receipt transaction.
There is no new database connection, independent data directory, history event or usage record.

- **Restart:** `running`/`waiting` from another server boot is projected as `unknown` until a status event confirms
  it. This is a read-only projection, including in rollback mode.
- **Parent deleted:** ordinary history deletion also removes its native document metadata and staging. Native
  ingest reauthorizes each input, and the worker refuses writes to a deleted parent tombstone.
- **Parent archived:** lists hide the native group (`hidden: parent_archived`).
- **Live/reconnect:** metadata includes a native revision. Polling refreshes changed blocks even when their `seq`
  did not advance, merges by sequence and follows every forward page. In-process subscriptions authorize the
  parent before registration and recheck its scope before delivering a committed notification.
- No usage-ledger writes: the parent's cost already covers its children.

## Read API (read-only, session only; widget/MCP get 403)

- `GET /api/chats/:parentId/native-subagents` -> metadata DTOs only (no transcript).
- `GET /api/native-subagents/discovery?parents=<comma-separated-ids>` -> compact sidebar metadata grouped by
  parent, at most 16 parents per request. Each parent goes through the same authorization and selected history
  facade. Missing and foreign parents both return an empty group; archived parents are hidden. Storage errors
  fail the request. Only `parents|workspaceId|workspaceFolder` are accepted. No transcript, native session or
  execution identifiers are returned; navigation task/title/model/harness text is bounded to 256/200/80/64 characters.
- `GET /api/chats/:parentId/native-subagents/:id`
- `GET .../:id/messages?after=<seq>|before=<seq>&limit=<n>` -> `{ entries, prevCursor, nextCursor, headSeq }`.
  Cursors are immutable per-subagent `seq`, so paging is stable while live ingest continues. Default limit 50, max
  200, page text budget 1 MiB.

Only `after|before|limit|workspaceId|workspaceFolder` are accepted; any other parameter (a path, config home,
session id) is `400 unsupported_parameter`. A foreign workspace or unknown parent is indistinguishable from
`404 parent_not_found`. History import is server-driven (`service.importHistory`): the server derives the native
session through the adapter, the client supplies nothing, and nothing starts a process.

## UI

The real workspace sidebar mounts `<cr-sidebar-native-subagents chat-id>` immediately under each live parent,
using the same compact tree layout as ordinary subchats, without section headings. A small **Subagent** label,
harness icon and accessible status icon distinguish these rows. Navigation prefers the short agent title over the
full task prompt, and the selected preview follows browser navigation. Empty groups render no row.
Ordinary descendants retain their existing rows, settled grouping and actions.
Native entities never enter the Chat registry or acquire archive/pin/drag/fork actions.
Mounted sidebar rows share one metadata discovery scheduler, initially and every 5 seconds while the document
is visible. Sequential batches of at most 16 parents discover persisted and new background agents even when
their parent is inactive. Empty rows have no individual GET or timer, and known agents have no separate polling
loop. The scheduler does not overlap reads, drops disconnected subscriptions, stops when no rows remain, and
keeps the previous projection on transient errors. Parent archival/deletion removes the group at the next refresh.

`<cr-native-subagents-panel chat-id>` mounts a separate read-only transcript, outside the parent's answer stream.
Messages and tools use the same `cr-sdk-block` component as the main chat, including copy and collapse controls.
The header stays compact; a task prompt missing from the transcript is available in a collapsed message block.
It uses the shared safe markdown engine (`html: false`), tool-output renderer and bounded report preview/expansion; tool input/output stays escaped. The parent composer and
transcript are hidden while the preview is open. A direct `/chat?chat=<parent>&subagent=<nsa_id>` loads/selects the
parent in a passive pane with no composer, socket or runtime. The implicit root form is also recognized. The SPA
route controller owns navigation and opens exactly one active pane; individual panels have no global popstate
listeners. Back/forward, reload and the return-to-parent action use the same routing path. Returning explicitly
to the parent restores its ordinary chat pane.

Agent/Task links are added by the real parent-history renderer only after a unique persisted `toolCallAlias`
correlates that tool call to a native entity of the same parent. Unrelated or ambiguous calls have no link.
Both regular and compact tool details navigate through the same route.

## Integration points and limits

- `shared-types/native-subagent.ts` defines the harness-neutral identity, execution, events, DTO and adapter.
- `room-kernel.persistNativeSubagentEvents(room, events)` captures native events independently of parent-turn
  filtering and parent history/broadcast. It checks the parent and harness; adapters can also call the service.
- The viewer polls every 5 s; `service.subscribe` provides an authorized, post-commit in-process hook. It is not
  a cross-process push channel; reconnect uses the durable read API.
- Claude and Codex implement discovery, import and alias capture through their adapters. Shared fixtures
  verify the common path; transport-specific controlled runs provide vendor acceptance evidence.
- Tests: `native-subagents.test.js`, `native-subagents-storage.test.js`, `native-subagents-model.test.js`,
  `room-kernel.test.js`, and `playwright.native-subagents.config.js` (real sidebar, history renderer and SPA router).

## Adapter capabilities

| Harness | discovery | live | history | status | Notes |
|---|---|---|---|---|---|
| claude | yes | yes | yes | yes | SDK messages + `listSubagents` |
| codex (app-server) | yes | yes | yes | yes | verified codex-cli 0.160.0; child threads on the parent connection + `thread/read`/`thread/turns/list` |
| codex (SDK fallback) | yes | no | yes | yes | history after the turn only |

Codex hydrates once per boot (`readOnAccessOnce`) and after every turn. Unavailable: spawn
prompt without a `spawnAgent` item, child control (send/interrupt), per-child usage.
An unfinished Codex child becomes `unknown` when its observation transport closes,
including when the parent finishes first. Only native terminal evidence can finish it.
The adapter reports `live: false` when the exec SDK fallback is enabled.
