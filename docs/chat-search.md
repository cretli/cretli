# Chat search index

A full-text index of chat content (`data/storage/chat-search.sqlite`) that lets agents and
the UI find a chat, active or archived, by what was said in it. The index is a separate
SQLite file with its own worker thread; the chat history store
(`data/storage/cretli-store.sqlite`) stays the source of truth. A failure of the index
never changes a history write.

Code map:

| Module | Role |
| --- | --- |
| `lib/chat-search/extract.js` | event → documents (title, user, assistant, thinking, tool) |
| `lib/chat-search/schema.js` | schema and migrations (`user_version`) |
| `lib/chat-search/index-store.js` | document upsert/delete and the FTS projections |
| `lib/chat-search/reconcile.js` | per-chat reconciliation, sweep pages, legacy import, admin operations (runs in the worker) |
| `lib/chat-search/sqlite-worker.js` | index worker thread |
| `lib/persist/chat-search-runtime.js` | main-thread client, write gate, bootstrap and declaration |
| `lib/chat-search/indexer.js` | queue, debounce, sweep, backfill, restore detection, pause |
| `lib/chat-search/commit-hook.js` | seam between the history/chat writers and the indexer |
| `lib/chat-search/chat-search-service.js` | process-wide service started from the server boot; `searchChats(params)` runs a ranked search in the index worker (`index_unavailable` when the index is not open) |
| `lib/chat-search/query.js` | query engine: normalization, synonym groups, chat-level ranking, family collapse, trigram fallback, scope filters, snippets, cursor pagination (runs in the worker) |
| `scripts/chat-search-eval.mjs` | golden-set recall@3 and p50/p95/p99 latency on the live index (read-only) or a fixture corpus |
| `lib/chat-search/chat-find.js` | `chat_find` contract shared by MCP and HTTP: validation, access scope, index status, 8 KB response cap |
| `lib/mcp/builtin/chat-tools.js` (`chat_find`) | MCP tool; in-process and remote (`lib/remote-api-client.js` → `GET /api/chats/search`) clients |
| `lib/routes/chats-routes.js` | `GET /api/chats/search`, and `GET /api/chats/content-search` on the index with a scan fallback |
| `scripts/chat-find-e2e-bench.mjs` | end-to-end `chat_find` latency through the real MCP handler (chat store list, scope, indexer status and search round trips to the index worker, response shaping) |
| `lib/routes/chat-search-index-routes.js` | admin routes |

## Identity and lifecycle

Every indexed chat has a row in `chat_meta` that stores the **source token** the index
reflects: `src_generation`, `src_epoch`, `src_revision`, `src_next_seq`,
`src_trimmed_through`, plus a `dirty` flag. The source token is read from
`chat_history_state (dataset_generation, chat_epoch, revision, next_seq,
trimmed_through_seq)` and the tombstone `chat_history_meta.deleted_at`.

`reconcileChat(chatId)` is the **only** write path from history into the index. The hook,
the sweep, the backfill and the admin operations all go through it. For one chat:

1. **No source state or a tombstone** → every document of the chat goes, the archive
   included. A tombstone also drops the title document and the `chat_meta` row. A chat
   without history (never written or purged) keeps its title document.
2. **Different `chat_epoch` or `dataset_generation`** (reset, delete and revive, copy over
   an existing target) → every document goes, the archive included, and the live part is
   indexed from zero.
3. **Same epoch, token moved backwards** (`revision`, `next_seq` or `trimmed_through_seq`
   lower than stored) **or the chat is `dirty`** → live documents (`archived_tier = 0`)
   and archive documents above the source `trimmed_through_seq` go, and the live part is
   indexed from zero. The archive at or below `trimmed_through_seq` stays. A dirty chat
   always takes this path, whatever the token comparison says: writes after a restore may
   already have moved the revision past the stored token.
4. **Same epoch, token forward** → documents at or below the source `trimmed_through_seq`
   become archive (`archived_tier = 1`); source rows with `revision > src_revision` are
   upserted. That covers new rows and stream deltas merged into an existing `seq`.
5. **Live seq set**: live documents above `trimmed_through_seq` whose `seq` no longer
   exists in the source go.
6. The token read at the start is stored and `dirty` is cleared. A write that races the
   pass moves the source past the stored token, so the next pass picks it up. Every step
   is idempotent.

Source reads use a lazily opened **read-only** connection to the history store inside the
index worker. It is reopened when the file identity changes, for example after a restore.
Each page is at most 500 source rows, read in one statement. Each index write is one
short `IMMEDIATE` transaction per page. No transaction spans pages, so the history WAL
checkpoint and other index requests never wait long.

Step 3 deletes live documents at or below a `trimmed_through_seq` that moved while the
index was behind, instead of archiving them. After a restore their `seq` may have been
reused for different content, so archiving them could keep text the chat never had.
Text trimmed while the index was not running is therefore not in the archive.

### Archive contract

- The **derived part** (`archived_tier = 0`) can always be rebuilt from history.
- The **archive** (`archived_tier = 1`) is the text of events indexed before the history
  store trimmed them. History no longer holds it, so it cannot be rebuilt. That is why
  the index file is in the backup (`store.chat-search` in `docs/storage-registry.json`).
- `delete` of a chat and `reset` of its history (new epoch) remove **all** of its
  documents, the archive included.
- Global changes (restore, a new control-state generation, admin rebuild) **keep** the
  archive at or below each chat's `trimmed_through_seq`.
- A copy (`copyChat`, fork) is a new chat: only its copied live events are indexed. It
  never receives the source archive or legacy content (see [Legacy import](#legacy-import)).
- The status reports the archive size (`archived_docs`) and the file size (`db_bytes`).

## Feeding

- **Hook.** `onHistoryCommitted` (`lib/persist/chat-history-service.js`) calls
  `noteChatHistoryCommitted` for every operation: an `append` (also one with an empty
  `appended` and a `recovered` replay), a `copy` (target chat) and a `delete`. The chat id
  goes into a Set, and a debounce of about 1 s drains it chat by chat. The note never
  awaits and never throws. Chat row changes (`publishChatCreated`, `publishChatUpdated`,
  `publishAutoTitle`) call `noteChatMetaChanged`, which refreshes `chat_meta` and the
  `seq = 0` title document. A committed message is searchable within about 1 s (the
  acceptance bound is 5 s).
- **Sweep**, at start and every 5 min: source chats are compared page by page (500
  chats) with `chat_meta`, and every difference is reconciled. Chats known only to the
  index are checked too. The sweep covers operations that emit no commit event (`reset`,
  explicit trims), lost hooks and crashes, within 5 min. Each sweep also refreshes the
  descriptive metadata from the chat rows.
- **Backfill** is the first sweep over an empty, rebuilt or wiped index. Its cursor
  (`index_meta.backfill_cursor`) is persisted after every page, so a restart resumes where
  it stopped; a follow-up plain pass covers the chats before the resumed cursor. Progress
  is `backfill_pct` in the status. A rebuild or wipe bumps an in-memory index epoch before
  its request reaches the worker: a pass (backfill or legacy import) started earlier stops
  without persisting its cursor or state, and a fresh pass starts once the reset is applied.
- **Restore detection.** `index_meta.control_generation` holds the control-state
  generation (`readControlState().datasetGeneration`) the index last synced with. The
  bootstrap writes the current one, and the dataset declaration in the control directory
  (`chat-search-dataset.json`) binds the file. Every sweep compares it before writing; when
  the value differs (a restore, or an index file restored from a backup), every chat
  becomes `dirty` and the pass reindexes them with `stale = true`. Without an index file (a backup from before the index), the
  runtime bootstraps a fresh one.
- **Pause.** While the history backend is not `sqlite` (`legacy`, `rollback-readonly`)
  or the dataset is paused after a restore, the indexer does not write. Its state is then
  `source_unavailable` and `stale = true`. The hook and the timers are installed even
  when the indexer starts inside a pause (the write gate refuses even the
  control-generation write then). Queued chats wait, and a resume poll (every 5 s) starts
  a sweep as soon as the source is usable again.
- **Fairness.** A sweep or backfill never holds the hook queue: each chat is its own
  worker request, so a hook drain runs between two chats of a long pass and a new message
  stays searchable within seconds.
- **Failures.** A chat whose reconciliation fails for another reason than a source outage
  keeps its old token and goes into a failed set. The pass does not move the persisted
  backfill cursor past it, does not mark the backfill done, skips the legacy import, and
  reports `degraded` with `stale = true` and `failed_chats`; a retry sweep runs after
  30 s.
- **Trim racing a pass.** Step 5 reads the live seq set together with a fresh source state
  in one snapshot and only compares seqs above the newer trim boundary, so documents a
  concurrent trim removed from the source become archive on the next pass instead of
  being dropped.

### Legacy import

Content trimmed from history before the index existed may still be in the legacy JSON
files (`data/chat-history/<chatId>.json`). After the backfill, the indexer imports it
once per chat, only with **proof of provenance**. All of these must hold:

- the chat has a `legacy_import_chat` row and its `source_sha256` equals the SHA-256 of
  the file;
- the chat is still in its import epoch: the current `chat_epoch` and
  `dataset_generation` equal the row's `import_chat_epoch` and
  `import_dataset_generation`, and also `legacy_import_meta.chat_epoch` (so no reset and
  no copy over it since the import);
- no tombstone;
- the index already reflects that epoch and the chat is not dirty;
- only `seq <= trimmed_through_seq` not yet in the index is written, as archive.

A copy target has no provenance row, so it is never imported. The JSON file and the
store keep the same `seq` numbers (the store import preserves them, gaps included). A
fixture test in `tests/chat-search-reconcile.test.js` checks this. Skipped chats are
counted per reason in `status.legacy_import.skipped`: `no_provenance`, `epoch_changed`,
`tombstone`, `sha_mismatch`, `no_file`, `nothing_trimmed` and so on.

## Querying

`searchChats(params)` (`lib/chat-search/chat-search-service.js`) calls `search` from
`lib/chat-search/query.js` in the index worker. Parameters:

| Field | Meaning |
| --- | --- |
| `query` | free text: one group per significant word (stopwords dropped, long words become prefixes) |
| `groups` | `string[][]` instead of `query`: alternatives inside a group are OR-ed (synonyms, dictation variants), groups are AND-ed on the chat, not on one message |
| `scope.workspaces` | access boundary resolved by the caller; `filters.workspaces` / `filters.workspace` only narrow it (intersection), and an empty list matches nothing |
| `filters` | `archived` (`include`/`exclude`/`only`), `harness`, `roles`, `since`/`until` (per message, applied in SQL before ranking), `chatIds` |
| `excludeChatId` | the calling chat; it and its descendants (forks, subchats) are left out |
| `collapse` | `false` lists family members separately; by default a family collapses to its root |
| `limit`, `cursor` | page size (max 30) and the opaque `nextCursor` of the previous page, bound to the same query |
| `now` | clock for the recency bonus (ISO string or ms); an unparsable value is `CHAT_SEARCH_INVALID_QUERY` |

Ranking: per-column weighted bm25 (title 8, user 4, assistant 2, tool 1, thinking 0.5); a
synonym group scores its best alternative (never their sum); the chat base is the sum of
the best document per group, multiplied by bonuses for an exact phrase, groups co-occurring
in one message, recency and words found in the chat title. The title bonus exists because
every role is a column of one FTS5 table, and bm25 length normalization uses the column
average over all rows, which crushes matches in the sparse `title` column. Free text of 3+
words keeps chats missing one word as a lower `partial` tier; when fewer than 3 chats match
fully, the trigram projection adds substring matches (`match: "substring"`).

Evaluation: `tests/fixtures/chat-search-golden.json` (≥ 20 queries, expected chat ids) and
`tests/fixtures/chat-search-corpus.json` (fictional paraphrases, neutral `/ws/*` workspaces).

```bash
node scripts/chat-search-eval.mjs --fixture                 # fixture corpus
node scripts/chat-search-eval.mjs --fixture --noise 5000    # + synthetic noise chats (families of 50)
node scripts/chat-search-eval.mjs --db <index.sqlite>       # a live index, opened read-only
```

Targets: recall@3 ≥ 0.85, p95 ≤ 300 ms, p99 ≤ 800 ms, every `required` query in the top 3.
A second latency pass repeats the golden queries with `excludeChatId` set to the largest
family (`exclude_*` fields, same targets). While the index reports an unfinished backfill,
the recall gate uses `recall_at_k_indexed`, which skips queries whose expected chats are not
indexed yet (listed in `unindexed`). `--stress` adds ungated queries made only of very
frequent words.

## MCP `chat_find`

Read-only builtin tool for agents. It finds **which chat** discussed something; `chat_search`
then scans one known chat for a phrase, and `chat_event` reads a hit.

| Argument | Meaning |
| --- | --- |
| `query` | free text, 2–300 characters (every significant word must match on the chat; with 3+ words a chat missing one word may follow) |
| `groups` | `string[][]` instead of `query`: one group per concept, each a list of synonyms, spellings and dictation variants, e.g. `[["adb","android debug bridge"],["vpn","tailscale","wireguard"]]`; at most 8 groups and 16 alternatives, an alternative up to 120 characters (a phrase is allowed) |
| `scope` | `workspace` (default) or `all` |
| `workspace` | substring filter on the chat workspace path |
| `include_archived` | default `true` |
| `harness`, `roles`, `since`, `until` | filters (roles: `title`, `user`, `assistant`, `thinking`, `tool`; dates are ISO and apply per message) |
| `collapse` | default `true`: forks and subchats collapse to their root |
| `exclude_self` | default `true`: the calling chat and its descendants are left out |
| `limit`, `cursor` | page size (default 10, max 30) and `next_cursor` of the previous call with the same arguments |

Exactly one of `query` / `groups` is required; any other invalid argument is
`VALIDATION_ERROR` (also an unknown `scope`, role or date, and a cursor of another query).

**Scope** follows `lib/mcp/builtin/chat-scope.js`, like the other `chat_*` tools. `workspace`
means the chats of the calling chat's workspace folder/file; `all` means every workspace. The
`workspace` filter narrows either scope; in `workspace` scope a filter that only matches chats
of another workspace is `OUT_OF_SCOPE` (pass `scope=all`), and a filter that matches nothing is
an empty answer. The scope becomes an allow-list of chat ids applied in the engine SQL, so
documents outside it are never ranked, counted or snippeted.

**Answer.** `items[{chat_id, title, workspace, archived, last_activity_at, score,
matched_groups, match, hits:[{seq, role, snippet, pointer, trimmed, chat_id?}], children?}]`,
`total`, `next_cursor`, `truncated`, `query`, `query_truncated`, `took_ms` and `index_status {state,
backfill_pct, stale}`. `pointer` is `cretli-ref chat=<id> seq=<n>` (`null` for a title hit,
`seq = 0`); `trimmed` marks text kept only in the index archive; a hit of another family
member carries its `chat_id`. The text block lists the same data. Snippets are untrusted chat
text (operator runs get the result wrapped like `chat_search`).

**8 KB cap.** Text plus `structuredContent` together stay within 8,192 bytes (UTF-8). The tool
first shortens snippets (180 → 120 → 80 → 60 characters), hits per chat (3 → 2 → 1) and related
chats (5 → 3 → 0), and on the last level also the chat metadata (title to 60 characters, the
workspace path to its last 80 characters). If that is still too large, it drops chats from the
end of the page, sets `truncated: true` and points `next_cursor` at the first dropped chat, so
paging never skips one. The first chat of a page is always kept, so a page is never empty while
results remain and the cursor always advances.

`query` echoes the engine's normalized groups (`{groups, mode}`). Normalization is NFKC, which
can make the echo several times longer than the validated input (one `㌀` becomes `アパート`), so
the echo has its own budget of 1,024 bytes of JSON: alternatives are clipped (40, then 16, then
12 characters) and trimmed per group (16 → 4 → 1); if that is not enough, `groups` is `[]` and
only `mode` stays. `query_truncated: true` marks a clipped echo. As a hard last resort, a chat
whose bare identity alone cannot fit is skipped with the cursor resuming after it, so the cap
holds in every case, including an empty page.

**Index availability.** `index_unavailable` when the index runtime is not open or is
`failed`/`closed`, or when the query itself fails in the worker. A `backfill`, `degraded` or
`source_unavailable` index still answers, with `index_status.stale = true` (results may be
incomplete). Fall back to `chat_list` / `chat_search` on `index_unavailable`.

The tool is in the priority set kept directly callable under the schema budget (`lib/mcp/mcp-budget-tools.js`), the internal
operator allowlist (`lib/operator/operator-tool-policy.js`) and the untrusted-result wrap list
(`lib/operator/operator-briefing.js`).

## HTTP search

`GET /api/chats/search` serves the same contract (shared `lib/chat-search/chat-find.js`) for
the UI and for the remote MCP client. Query parameters: `q` or `groups` (JSON `string[][]`),
`scope` (default `workspace` when `workspaceFolder` / `workspaceFile` is given, otherwise
`all`), `workspace`, `archived=include|exclude|only`, `harness` and `roles` (comma lists),
`since`, `until`, `collapse=0`, `excludeChatId`, `limit`, `cursor`. Access is that of the
other `/api/chats` list routes: the app session sees every chat, widget access only its own
scoped chats (the allow-list is always applied for a widget, also with `scope=all`). The widget
API gate (`lib/widget/widget-http.ts`) lets a widget session through to this exact path only;
the index admin routes under `/api/chats/search/index/*` stay host-only. The
answer is `{ ok, untrusted: true, items, next_cursor, total, page, query, took_ms,
index_status }` without the 8 KB cap. Errors: `400 VALIDATION_ERROR`, `403 OUT_OF_SCOPE`,
`503 index_unavailable`.

`GET /api/chats/content-search` (voice `chat_ops search`) keeps its response shape
(`results[{chatId, title, snippet, at}]`, `scannedChats`, `truncated`, `timedOut`) and adds
`engine`. When the index is `ready` or `degraded` it answers from the index (user and
assistant text of the whole history, one row per chat, at most 8 rows, snippets ≤ 160
characters; `scannedChats` is the number of chats in scope, `timedOut` is false). Otherwise,
or when the index query fails, it runs the old bounded scan (`engine: "scan"`).

### End-to-end latency

```bash
node scripts/chat-find-e2e-bench.mjs --fixture --noise 2000                      # synthetic index + chat list
node scripts/chat-find-e2e-bench.mjs --chats <chat-list.json> [--db <index.sqlite>]  # live index, read-only
```

Live mode requires an explicit `--chats` chat list export (a JSON `{ "chats": [...] }` object
or a bare array, e.g. the saved body of `GET /api/chats`): chats live in SQLite, so the script
never falls back to a `data/chats.json`. `--db` defaults to `<data dir>/storage/chat-search.sqlite`.

The timed region is one call of the real MCP handler in the server process: argument
validation, the chat list from the production chat store (`peekMcpChatRows`, seeded from the
`--chats` export or the fixture into a temporary data dir (the live data dir is never written), warm cache as in a running server), access
scope resolution, the index status through the service (the real indexer's `status()` with an
`indexStats` round trip to the index worker), the search round trip to a worker that owns the
index connection (opened `readOnly`), and the response shaping. Only the MCP JSON-RPC transport
between the harness and the server is not included. The indexer is never started, so the
reported state is `starting` (the query path is the same as in `ready`).

Target: `chat_find` p95 ≤ 500 ms per pass (`scope=all`, and `scope=workspace` from a session in
the workspace with the most chats, the biggest id allow-list), golden set × 5 warm repetitions,
every answer ≤ 8 KB and no error. Measured on 2026-12-05 on the live index and chat list
(14,883 chats; workspace pass 11,242 chats): `scope=all` p50 46.4 ms / p95 272.0 ms / p99
343.3 ms; `scope=workspace` p50 91.7 ms / p95 320.1 ms / p99 391.0 ms; largest answer 8,189
bytes. Synthetic index (fixture + 2,000 noise chats): p95 49.1 ms (`all`) / 8.0 ms
(`workspace`).

## Admin routes

All routes need the authenticated app session, like the other admin routes.

| Route | Effect |
| --- | --- |
| `GET /api/chats/search/index/status` | state, `stale`, backfill progress, legacy import, `chats`, `dirty_chats`, `failed_chats`, `archived_docs`, `db_bytes`, last error |
| `POST /api/chats/search/index/rebuild` | rebuilds the derived (live) part: every chat becomes dirty and the sweep reindexes it. The archive stays. |
| `POST /api/chats/search/index/wipe` with `{ "confirm": true }` | drops everything, **the archive included**; backfill and legacy import start over. Without `confirm: true` it answers `400 CONFIRM_REQUIRED`. |

Without a running index the routes answer `503 index_unavailable`. The status route
reports `state: "unavailable"` with the open error.

States: `starting`, `backfill`, `ready`, `degraded` (some chats failed to reconcile),
`source_unavailable`, `failed`, `closed`.

## Measuring on live data

`scripts/chat-search-measure.mjs` builds a fresh index from a **copy** of a history store
in a temporary directory. It reports the backfill time, the index size against the
1.5 GB budget and the worst main-thread event-loop delay:

```bash
sqlite3 data/storage/cretli-store.sqlite ".backup /tmp/store-copy.sqlite"
node scripts/chat-search-measure.mjs --store /tmp/store-copy.sqlite --legacy-dir data/chat-history
```

Output fields: `backfill_ms`, `chats`, `archived_docs`, `legacy_import`, `index_bytes`,
`within_budget`, `event_loop_max_ms`, `event_loop_p99_ms`, `last_error`.

- **Size budget.** The target is `index_bytes <= 1.5 GB` after the backfill. If the
  budget is exceeded, the trigram index (`chat_tri`) is limited to the `title` and `user`
  roles. Record that decision and the measured numbers here.
- **Event loop.** Every transaction and extraction runs in the index worker, and the
  main thread only schedules. The target is no main-thread block above 50 ms during the
  backfill (`event_loop_max_ms`). The automated test
  (`tests/chat-search-reconcile.test.js`) checks p99 < 50 ms and max < 250 ms on a
  synthetic backfill. It uses this looser max bound so a GC pause on a loaded CI host does
  not make it flaky.
- **Backfill time** depends on the history size. The status shows progress during the
  backfill.

Measured results:

| Date | Store size | Chats | Backfill | Index size | Loop max / p99 | Decision |
| --- | --- | --- | --- | --- | --- | --- |
| _not measured on live data yet_ | | | | | | |
