# Shared storage contract

Status: amended design after the Opus 5.5 review, not implemented behavior.
Owner: persistence TODO A1 (`7a287da9-a8ce-4058-8379-3dde2e4a0504`).
Consumer: backup TODO B1 (`5cf09e77-8278-497e-bd97-91227686ac06`).
Related designs: [persistence](persistence-design.md),
[settings and backups](settings-backup-design.md),
[archive profiles (B1)](backup/archive-profiles.md).

## Registry and dependencies

There is one versioned registry, proposed as `lib/storage/store-registry.js`,
owned by A1 and consumed by both migration and backup. This document is its initial
contract. A1 produces the concrete inventory and baseline report before implementation
of either project; B1 adds archive schemas without duplicating the inventory.

Each registry entry specifies: stable store ID, domain owner, backend/schema version,
managed relative paths, bootstrap/backend markers, every writer and lock acquisition
order, buffered writes, secret-field classification, dependencies, strict raw-source
validator, logical export adapter, snapshot/flush strategy, restore/migration adapter,
durability/ACK contract, cache invalidation and automatic execution hooks. Include
recovery queues and retained usage journals even when their backends are unchanged.
Unknown writers, path aliases or unresolved transactions fail the snapshot capability
check instead of yielding a supposedly complete archive.

B1 adds three archive profiles on top of this registry (details in
[archive profiles](backup/archive-profiles.md); schemas in `lib/backup/schemas/`):

1. **`portable-settings-v1`** — versioned JSON with classified fields and explicit
   omissions; not a raw `config.json` dump.
2. **`conversations-v1`** — ZIP manifest plus JSON history payloads and optional Markdown
   (Markdown is never executable configuration).
3. **`data-backup-v1`** — ZIP with versioned `manifest.json`, random archive ID, per-member
   SHA-256 digests, persistence backend/schema markers, record counts and omissions.

Backup consumes one registry: export adapters, flush/lock participation and restore
capability checks reference the same store IDs and lock order. B1 defines the manifest
contracts and validation layer; A1 remains the sole registry implementer.

Dependency graph: A1 → B1 → B2 → B3 → B4 (offline recovery) → B5 → B6 → B7.
Separately, A1 plus its go/no-go record → A2 → A3a (history). A3b (metadata)
requires A3a and B4's verified offline recovery. A4 → A5 → A6 follows A3b.
B7 integrates the selected backend and approved A slices; if A stops at standardized
stores, B remains implementable on those stores. B2/B3 never depend on full migration.
These are explicit acceptance dependencies, not automatic TODO approval or execution.

## Backend decision and synchronous callers

A1 compares: current JSON/caches; incremental SQLite with bounded main-thread calls;
incremental SQLite in a worker. Use the same workloads, retention and FULL durability.
Freeze numerical latency, event-loop, queue-age, I/O and complexity budgets after
baseline and before selecting a variant. Adopt only a variant meeting correctness
and durability gates, interactive/critical-command budgets and measured I/O benefit.
Select the simpler passing variant when the worker adds no measured responsiveness
benefit. If neither SQLite variant meets the gates, stop consolidation and retain
standardized stores; B continues through the same adapters. No forced optimization
rounds or weakened durability to manufacture a passing result.

Inventory all synchronous callers and read-modify-write critical sections. Keep a
domain on its legacy synchronous adapter until its callers and whole atomic commands
are converted together. There is no synchronous facade waiting on a worker, no
`Atomics.wait` on the HTTP/WS thread, and no lock held across unrelated `await` calls.
If main-thread SQLite wins, measured maximum synchronous operation duration applies;
bulk backup/migration stays outside the interactive event loop.

## History operations and acknowledgements

Persist command receipts with `(datasetGeneration, commandId, requestDigest, result)`
in the same transaction as inserts, coalesced updates and history revision. Retrying
the same ID/digest returns its committed result; the same ID with another digest
fails. Generate IDs before dispatch and retain them on timeout/retry. Worker loss
after COMMIT cannot append a delta again. Preserve the mapping of every input record
when coalescing; do not silently drop deduplication identities.

Client record identity is `(datasetGeneration, chatId, producerId, clientSeq)`.
`producerId` is a random persisted queue identity, rotated only with a new queue
epoch; it is not a fingerprint. Multiple tabs coordinate sequence allocation
transactionally. Server streams use an explicit run/attempt producer and stable
operation IDs. Receipts survive event trimming for the chat's lifetime. An explicit
producer retirement may remove receipts only after requests from that producer
are fenced. A previously accepted, pruned record returns an already-accepted receipt,
not a fabricated new event.

Protocol-v2 writes require generation and producer identities. Old clients and
legacy queues without them cannot silently append after rollout: return a typed
upgrade/reconciliation response and preserve unsent content. Migrate historical
`clientSeq` as legacy metadata, not a guessed global uniqueness key. User-reviewed
reconciliation of a legacy queue creates new v2 identities; it is not automatic
replay and does not claim historical deduplication certainty.

Display-only stream updates may be provisional. Client accepted-record ACKs, server
persisted-history notifications, final-run durable completion and executable intent
ACKs occur after commit. Keep stream buffers until their receipt commits; failures
retain/retry with stable IDs and report persistence failure. Group-commit stream
batches under frozen byte/time limits; prioritize Stop, claims, intents and final
flush, without starving ordinary writes. FULL remains the default. Tests distinguish
provisional UI from acknowledged state; SIGKILL is not a power-loss simulation.

History revision increments on coalesced changes as well as new events and is
durable within a `(datasetGeneration, chatEpoch)` pair. Replacing/resetting history
rotates the epoch; recovery rotates the dataset generation outside the restored
payload. Old numeric revisions are never compared across these pairs.

### Command receipt retention

Only `decisions.sqlite` prunes receipts; history receipts keep the chat-lifetime contract below, and
todos/chats receipts are untouched (follow-up). In `decisions.sqlite` receipts are pruned after 7 days by the storage worker in 5000-row batches (hourly, first run
shortly after boot). Before the first prune that removes more than 10% of the store's receipts a
verified `VACUUM INTO` copy is written to `data/backups/storage/<file>-pre-receipts-prune-<ts>.sqlite`;
without it nothing is deleted, and copies are never removed automatically. Details and the
retry-window rationale: `lib/storage/receipts.md` "Retention".

## Maintenance and recovery control

Use one maintenance coordinator for migration and online backup. Bootstrap locates
its control directory outside all restore-managed paths, even when the data directory
is a mount point. Persist the maintenance lease, external fence/generation, restore
pause and recovery journal there; archives do not replace them.

Acquisition sequence: acquire coordinator lease; gate all registered mutation/run
entry points, including HTTP, WS and subprocess writers; wait for active mutations;
defer if provider work cannot drain safely; flush buffers without clearing failed
writes; acquire each store lock in the registry's fixed order; resolve journals;
verify owner/fence tokens; create the bounded snapshot. Release store locks and
gates after staging, before compression. Always release on failure; a failed flush
publishes no backup. A1 fixes time/event-loop budgets and lock order; B6 enables
online copying only after every participating writer honors the coordinator.

MVP full backup and restore are offline. Their CLI acquires exclusive instance and
store ownership, verifies managed processes are stopped and cleanly flushed, and
refuses an active or unknown writer. Per-file hard links are optional only for files
verified immutable after publication; append journals and SQLite use their own
snapshot strategy. Copy SQLite with a supported backup API or a cleanly closed
database; run `integrity_check` and `foreign_key_check` on staged copies.

Open-time checks: header, schema-history and `foreign_key_check` always run. A
successful full check records `lastFullCheckAt` in `<db>.full-check`, separate
from the clean-shutdown marker. After an unclean exit, a stamp younger than 24
hours allows the database to open immediately; a full `integrity_check` then
runs on a separate read-only worker connection. Missing, malformed, mismatched
or WAL/journal-invalid clean markers count as unclean; a fresh independent stamp
still allows the deferred path. A deferred check that finds
corruption writes `<db>.check-failed`, alerts in the server log and makes the
next ordinary open refuse the store as `corrupt`. Operational recovery:
preserve a copy of the database and sidecars, restore or repair the store, then
start with `CRETLI_STORAGE_FULL_CHECK=1`; a successful synchronous full check
clears the failure marker. Missing or stale stamps keep the synchronous full
check on the startup path. A valid clean marker also permits the existing
7-day integrity-check interval. `fullCheck: true` and
`CRETLI_STORAGE_FULL_CHECK=1` bypass a failure marker and force a synchronous
full check; the marker is retained if that check fails.

Restore replaces only registered managed paths and their backend markers. Preserve
auth/TLS/harness homes, control directory, backup destination and unknown unrelated
files. Stage and rename on each destination filesystem; never assume the entire
data root or a mount point can be renamed. A durable per-path roll-forward journal
tracks prepared/replaced/verified actions; startup completes recovery before opening
stores or launching any automatic work. Verified previous files support explicit
rollback/reconciliation. Unsupported schemas fail before replacement.

Pre-migration archives restore their original backend markers and approved schemas
through registered legacy readers; then supported forward migrations run while
paused, against the restored content. Never interpret an old JSON marker as a new
empty SQLite database, ignore a bootstrap override, or reopen an incompatible
backend. If no matching reader/migration exists, fail during preview. Rollback after
new writes requires reconciliation, not an old snapshot.

Server writes, including history HTTP/WS and offline replay, reject missing or stale
generation after the protocol rollout. Restore allocates a fresh external generation
and advances recovery fencing beyond both the snapshot and external high-water mark;
old ownership tokens and callbacks cannot become valid again. Preserve offline
queues for explicit reconciliation rather than stamping them with the new generation.

## Execution and runtime boundaries

Every imported executable or external connection definition (MCP command/args/env,
executable path, endpoint URL) starts disabled, even when its plugin is installed.
Preview displays the definition; separate explicit activation is required. Import
does not probe endpoints or install/run code. The external restore pause is enforced
by watcher/Scout, run recovery, mailbox/outbox, title/archive background work, backup
scheduler, push delivery and MCP auto-start. Offline restore tests observe zero
spawned processes and zero outgoing push; independent approved actions can resume
only through explicit re-enable controls.

The new storage/backup feature requires Node at least 22.18 and a supported bundled
SQLite (>= 3.51.0, `MIN_STORAGE_SQLITE_VERSION`) with applicable correctness fixes; A1 records and tests the exact matrix.
Update the package/runtime checks in A2/B4 before using native backup APIs. Existing
installation export must return a typed unsupported-runtime result on older Node,
not fall back to copying a live SQLite main file.

Advisory re-check (2026-10-23): `MIN_STORAGE_SQLITE_VERSION` 3.51.0 was re-checked
against the upstream SQLite release history and the CVE list published at
https://sqlite.org/cves.html (see also https://sqlite.org/changes.html); no
advisory affecting 3.51.0 and later was identified there, so the minimum stays
3.51.0. Re-run this check whenever the minimum or the tested Node pair changes.
Node floor: `engines.node` (package.json), `runtimeMatrix.enginesNode`
(docs/storage-registry.json) and `MIN_STORAGE_NODE_VERSION` must agree;
`tests/storage-runtime-check.test.js` fails on any mismatch, and
`scripts/start-server-node22.sh` exits with an error on an older Node.

Corrupt source histories are quarantined with raw-byte digests and an explicit
report. Never append over a corrupt history as a new empty document. Migration and
backup fail for a selected corrupt store; repair or explicit exclusion is a separate
operator action. The usage journal remains authoritative unless A1 measurements
justify its migration; its existing fsync/CRC/idempotency/retention and accounting
totals remain part of every backup and acceptance contract.

## Protected-class queue expiry retry

A request of a protected priority class (`stop`, `claim`, `intent`, `final`) whose queue wait expires is re-queued
by the worker host up to `protectedExpiryRetries` times (default 3). It never ran, so this is safe. Every re-queue
restarts the full `deadlineMs` window: the total wait can reach (1 + retries) x the caller's `deadlineMs`. `normal`
requests are never retried and still shed. Delegation mailbox (ack/report) history cards are submitted as `final`
(`MAILBOX_HISTORY_PRIORITY` in `lib/delegation-mailbox.js`, forwarded through `callOptions.priority` of
`appendChatHistoryEvents`).

## Todos SQLite backend, marker, migration, rollback

Implements ADR [storage-todos-worker-decision.md](storage-todos-worker-decision.md) sections 3 and 5 for
`store.todos`. **Production is not switched**: no production data dir has a marker. The marker is written only by
`scripts/migrate-todos-to-sqlite.js --apply`, and against the live data dir that command needs
`--phase4-cutover` (see below).

**Server startup and shutdown (phase 2b).** `server.js` opens the todos backend once with `openTodosService`
(`lib/persist/todos-runtime.js`). This happens after offline-restore recovery and is awaited before the HTTP
listener or any background worker can touch a todo. The service is fail-closed and the marker alone selects the
backend:
- no marker: the legacy JSON backend stays installed and nothing is started;
- `sqlite`: `openTodosRuntime` starts the worker host on the existing store (`create: false`) and checks the
  dataset binding, then the row backend is installed behind the facade (`setTodosBackend`);
- `legacy-rollback`: the verified rollback runtime starts with an owner fence one above the recorded high-water
  mark;
- if the open fails (unreadable marker, missing or empty file `todos_store_missing`, unbound file or generation
  mismatch, corrupt file), the facade gets a backend that refuses every call (`todos_backend_unavailable`) and the
  server logs `Cretli: cannot open the todos backend (<code>)` and exits 1. It never creates an empty store and
  never falls back to JSON.

At shutdown, after delegations and buffered history have drained, `closeTodosService` closes the worker host
(the store is closed cleanly and the WAL checkpointed) and installs a refusing backend (`todos_backend_closed`), so
a late caller cannot write JSON behind a `sqlite` marker. Under the legacy backend close is a no-op. Evidence:
`tests/todos-migration.test.js` covers selection by marker, a restart that reads a committed write, the missing,
corrupt and unreadable-marker cases, and that the worker thread is gone after close.

**Backend marker (`<dataDir>/todos-backend.json`).** Absent = legacy JSON (`todos/<key>.json`). `sqlite` =
exactly the named store (`todos.sqlite`, bound to the marker's dataset generation); a missing or empty
file, an unbound file or a generation mismatch is an error (`todos_store_missing`, `todo_store_unbound`,
`todo_generation_mismatch`), never an empty store and never a fallback to JSON. `legacy-rollback` = legacy
JSON over a verified rollback export whose manifest hash the marker pins. An unreadable or inconsistent
marker refuses (`todos_marker_invalid`). Writes are compare-and-swap on `revision`.

**Facade backend (`lib/persist/todos-backend-sqlite.js`), row-level since phase 2a.** Each facade mutation
is one call of the SQLite `TodoRepository` (`lib/persist/todo-repository-sqlite.js`): one receipt-wrapped
worker transaction (`todos.rows.*`, `lib/storage/todos-rows.js`, schema v11) over the affected row and its
O(depth) ancestor chain, with CAS on `expectedUpdatedAt`. There is no scratch overlay, no committed-document
cache and no whole-document read or serialization on the main thread. The facade's success and the autopilot
nudge (derived from the returned ChangeSet) follow COMMIT; a rejected command publishes nothing.
`unknown_commit` is reconciled with `resolveUnknown` on the same `commandId`.

**Facade contract on this backend (phase 2a; callers move to the repository in phase 3a).**
- Mutation results carry the affected item and the ChangeSet (`{ item, items: [item], changeSet, partial:
  true }`); `items` never holds the workspace.
- `listTodos`/`exportSnapshot` are refused with `DOCUMENT_API_UNSUPPORTED`; bounded reads are
  `listPage`, `listChildren`, `counts`, `search` (FTS5), `readyLeaves`, `streamSubtree`, `getDetail`.
- Of the legacy `updateTodo` normalization only non-empty titles and `linkedChatId` (appends to
  `linkedChatIds`, link-only keeps the item revision) are applied; load-time normalization (feedback report
  separation) and the legacy operation receipts (`operation` / `creationOperation`) are not, so those facade
  tests are skipped on this backend until phase 3a.
- `commitWatcherTodoCommand` spans the watcher JSON document and the SQLite todo: check the watcher row, commit
  the todo transaction (fence, CAS, claim eligibility re-validated in the transaction), write the watcher row
  under its file lock with the same CAS, and on rejection compensate with an inverse patch CAS'd on the
  committed version. No file lock is held across an `await`; a crash between the two writes leaves the todo
  change without the watcher write (no SQLite-side journal yet). `decide`/`guard` callbacks receive the
  bounded neighbourhood of the todo (`itemsPartial: true`), not the workspace.
- `scripts/benchmark-todos.js` still drives the retired whole-document facade and is skipped until phase 4.
- The v7 document tables stay for the offline tools: `todos.importDocument` also rebuilds the row tables of the
  workspace in the same transaction, and once a workspace has row writes (row revision > 1, or it exists only
  as rows) `todos.exportDocument`/`todos.workspaces` read the row tables, so a rollback export taken after a
  row-level ACK carries that write. `todos.exportPage` is still v7-only.

**Migration (`scripts/migrate-todos-to-sqlite.js`).** Offline, writers stopped. Plan (default / `--dry-run`)
writes nothing and prints the manifest (SHA-256, bytes, items, idempotency keys per file) and a plan hash.
`--apply --confirm-plan <hash>` imports into a new staging store, re-opens it read-only and verifies
workspace set, per-workspace counts, item IDs and order, `parentId`/`siblingIndex`, per-item field sets
(unknown fields) and the canonical hash of every exported document against the source; re-hashes the sources
(a changed source voids the run), publishes the closed store and only then writes the marker. The JSON files
are left byte-identical and made read-only.

The same transaction also builds the row tables of schema v11: rows, blobs, `order_key`, counters, derived
columns, FTS5, `todo_material_ref` and `todo_idempotency`. `verifyTodosRowsAgainstDocs` checks them, and any
mismatch refuses with a `todos_verify_rows_*` code:
- per-status counts and the total from `workspace_counts`;
- no counter drift (`todos.rows.verify`);
- the items rebuilt from the rows equal the source items in document order, and their canonical hash equals the
  source's;
- every row has an FTS entry, and the FTS table matches the rows one to one;
- `todo_material_ref` holds exactly the `$ref` `leafMaterial` references, and `todo_idempotency` holds exactly
  the importable idempotency entries;
- fingerprint v1 -> v2 (todo-scalable-architecture.md 3.3.1): the import validates every tree-scope proof once
  with the legacy v1 algorithm over the source, exactly like the legacy read model. A valid proof is re-stamped
  in the rows with `evidence.fingerprintVersion = 2` and `evidence.treeFingerprintV2` (the v2 fingerprint of the
  stored subtree: per-node `H("todo-node-v2", id, parentId, material)`, per-tree
  `H("todo-tree-v2", node, sum of child tree hashes mod 2^256)`); a stale proof gets no stamp. The row engine
  judges a stamped proof by the v2 fingerprint only, so a material, identity or edge change invalidates it. The
  legacy `treeMaterialFingerprint` is kept and the logical export strips the stamp, so exported documents stay
  valid for the legacy readers and equal the source. A stamp already present in a source document is never
  trusted (the import then fails `todos_verify_rows_items`). `todos_verify_rows_fingerprint` refuses a missing
  conversion, a stamped stale proof or a lost legacy value. Counts: `treeProofsChecked`, `treeProofsConverted`,
  `treeProofsStale`. The v2 value is computed at read time (no stored `tree_fp` column yet);
- the integration state, detail and ancestor-tree coverage (`coveredByTreeId`) of every item read from the row
  engine equal the legacy v1 read model over the source: 0 integration-state changes across the v1 -> v2 import.
  A follow-up covered by a current ancestor tree proof counts as integrated when its source (outside that tree)
  is derived, as in the reference; a command that touches a node with tree evidence (adding, changing or
  removing it) or a node inside such a tree re-settles the sources of the followers below it.

Two things the import normalizes deterministically are reported as counts, not refused: `siblingIndex` becomes
the dense rank of the import order, and a parentId that names no item becomes `''`. Statuses are imported
verbatim, so a container whose stored status disagrees with the roll-up of its children is counted in
`containerStatusDrift`. A document saved by the legacy server has none of these.

`rehearse --data-dir D --dataset-generation G [--staging-dir S] [--keep]` runs the same import and verification
into a staging directory outside `D`. It writes nothing into `D` and never writes a marker; use it on a copy of
a real workspace. "Outside" is checked lexically and physically (realpath of `D` and of the nearest existing
ancestor of `S`, before and again after creating `S`), so a symlink into `D` is refused
(`todos_staging_inside_data`) before any write. `--apply` refuses (`todos_cutover_not_approved`) when `--data-dir` is the live data dir (the
project `data/` or the configured `CRETLI_DATA_DIR`) unless `--phase4-cutover` is passed. The production cutover
waits for the phase 4 gates and the scale-compatible rollback.

**Rollback.** Before any durable ACK of the sqlite backend the original JSON still equals the store and is an
acceptable rollback source. After the first ACK (a command receipt, or documents that differ from the
imported ones) a plain JSON backup would lose writes and is rejected (`todos_rollback_source_stale`). The
tool `rollback-export` writes a fresh logical export (strict legacy documents) plus
`rollback-control/` (manifest with the store fingerprint, all receipts, fencing high-water mark); it hashes
the store before and after. `rollback-activate` verifies the export against the current store (a later write
makes it stale, `todos_rollback_export_stale`), preserves the previous `todos/` directory, installs the
export and selects `legacy-rollback`; the legacy runtime then starts only if the export still verifies
against the manifest hash pinned in the marker. `plainLegacyBinaryCompatible` is false: an older binary does
not read the marker and must not be pointed at these documents.


**Rollback runtime is sidecar-aware** (`lib/persist/todos-backend-rollback.js`). Under the `legacy-rollback`
marker `openTodosRuntime` needs an owner `fence` epoch strictly above the recorded high-water mark (the mark
is raised to it and never lowers; every mutation re-reads it and a fenced-out older owner is refused,
`todos_rollback_fenced`). Startup verifies the pinned manifest, the export documents and receipts, the
`todos-rollback-state.json` ledger (written by `rollback-activate` before the marker) and that every live
`todos/<key>.json` hashes as the last committed state; a modified, missing or extra document, a missing
ledger or a tampered manifest/receipts file fails closed. `backend.command({ datasetGeneration, commandId,
requestDigest }, method, args)` returns the recorded result of a sidecar or earlier receipt (digest must
match) without re-applying it. Every facade mutation goes through one choke point; `store.withCommand({ commandId, requestDigest }, fn)`
(AsyncLocalStorage) gives the mutations inside `fn` a command identity (a batch gets one ledger entry per
operation). Open, fence publication and each (fence re-check, mutation, ledger write) run under one
cross-process lockfile (`todos-rollback-state.lock`, stale owners taken over). Gap: existing production
callers do not pass a command id yet, so they have no ledger entry; a crash between a document write and the ledger update fails closed at the next start.

## Test isolation and chats.json safety nets

- **Hard write block.** When `NODE_TEST_CONTEXT` is set (`node --test`) or `CRETLI_TEST=1`, resolving the real project data dir (`<repo>/data`) through `resolveDataPath()` throws `CRETLI_TEST_REAL_DATA_WRITE` (so does the chats.json backup/quarantine path via `assertDataWriteAllowed()` in `lib/test-write-guard.js`). Tests isolate the data dir with `import './helpers/isolated-data-dir.js'` as the first import.
- **Guard test.** `tests/test-data-isolation-guard.test.js` fails for a test that reaches `lib/persist/` directly, through static/dynamic/re-export import chains (`.js`, `.mjs` and `.ts` sources), without isolating the data dir first: `isolated-data-dir.js` must be the first import, or `CRETLI_DATA_DIR` must be assigned before any static import that reaches `lib/runtime-paths.js`.
- **chats.json backups.** `lib/persist/chats-shrink-backup.js` copies chats.json to `chats.json.pre-shrink-<ts>.json` (newest 5 kept, warning logged) before a write that drops more than 20% or more than 100 chats, and keeps one `chats.json.daily-<date>.json` per day (newest 7 kept).
