# Performance benchmark (`scripts/perf-bench.mjs`)

Realistic load benchmark. It generates a deterministic, synthetic dataset in the production
SQLite layout, boots `server.js` against it and drives what the UI and the Watchers do at the
same time: the Todo/Watcher/Decisions panels, the chat sidebar, N streaming chats over
WebSocket, 12 Watchers in `observe` mode and a human resolving decision cards in series. The
result is per route (p50/p95/p99/errors) plus the server's own measurements, and two reports
can be compared with a regression gate.

```
node scripts/perf-bench.mjs                                   # quick mode (~2 min)
node scripts/perf-bench.mjs --mode full --out full.json       # full mode (~15 min), retention + backup in the background
node scripts/perf-bench.mjs --out before.json                 # ... change the code ...
node scripts/perf-bench.mjs --out after.json
node scripts/perf-bench.mjs --compare before.json after.json  # exit 1 on a p95 or error-rate regression
node scripts/perf-bench.mjs --compare before.json after.json --enforce-slo
node scripts/perf-bench.mjs --table after.json                # markdown summary
node scripts/perf-bench.mjs --generate-only /tmp/bench-data-1 # dataset only, kept for inspection
```

## Isolation

- The benchmark only uses a directory it created itself in this process
  (`mkdtemp` directly under the OS temp directory, private mode, ownership token). It refuses
  the repository `data/`, any existing or copied directory, symlinks and paths outside the temp
  directory (`scripts/perf/bench/owner.mjs`).
- `lib/runtime-paths.js` resolves the data directory once at import time, so the benchmark binds
  `CRETLI_DATA_DIR` to its directory **before** any application module is loaded; the generator
  refuses to write when the process data directory is not the owned one.
- The server under test runs through `scripts/perf/bench/server-entry.mjs`, which exits before
  importing `server.js` unless it was spawned with the parent's IPC channel inside an owned
  directory. Its environment is minimal (`PATH`, locale, temp `HOME`): no credentials, alternate
  data/control directories, Redis or harness configuration are inherited. It binds `127.0.0.1` on
  a free port, its cwd is a synthetic workspace, and a synthetic password is set through
  `/api/setup`.
- Every row comes from the generator (seed + index). Titles and texts start with
  `Synthetic benchmark content`; nothing is copied from a real data directory. Paths of the temp
  root are replaced with `<bench-root>` in the server metrics written to the report.
- The directory is removed afterwards unless `--keep` is given; `--generate-only <dir>` moves the
  finished dataset to a new name directly under the temp directory and never overwrites.

## Dataset

| Store | Rows (default) | Layout |
| --- | --- | --- |
| Chats | 20 000 over 12 workspaces, every third later chat is a fork | `chats.json` (the store the server boots on) |
| Chat history | 4 KiB records; quick ≈ 200 MiB, full ≈ 3 GiB (`--history-mb`) | `storage/cretli-store.sqlite` via the store's own `history.appendEvents`, SQLite backend marker selected |
| Delegations | 10 000 terminal implement/review jobs with reports | `delegations.sqlite` (+ migration markers, `CRETLI_DELEGATION_STORE=sqlite`) |
| Decision cards | 20 000 plan approvals, 50 open | `decisions/decisions.sqlite` |
| Todos | 2 000 per workspace (trees, draft plans for the open cards) | `todos/<sha256(folder)>.json` (the document API the UI uses) |

Same seed and sizes give the same rows (`tests/perf-bench-generator.test.js`).

## Load profile

All of these run concurrently for `--load-seconds`:

| Actor | What it does |
| --- | --- |
| UI lanes (`--concurrency`) | each lane walks the panel polls with a 250 ms pause: `GET /api/health`, `/api/workspace-watcher`, `/api/workspace-watcher/blocked`, `/api/decisions`, `POST /api/chats/history-batch` (8 chats), `/api/native-subagents/discovery` (16 parents), `/api/chats/:parentId/native-subagents`, `/api/chats/agent-states`, `/api/todos`, `/api/chats`, `/api/notifications`, rotating over the workspaces |
| Chat streams (`--streams`) | real WebSocket clients on `/ws-agent-sdk`; the server entry broadcasts a synthetic text delta into each SDK room every 100 ms through the production `broadcastRoom`, and persists a finished message every 2 s through `appendChatHistoryEvents`. Only one persistence batch is active; a busy batch skips the next persistence interval (reported as `skippedPersistBatches`). No model or agent runs. |
| 12 Watchers | every workspace Watcher is set to `observe`; one `POST /api/workspace-watcher/tick` per workspace every 5 s on top of the server's own scheduler. Any agent start fails the run. |
| Human | open cards are resolved in series of 5 (`GET /api/decisions`, then `POST /api/decisions/:id`, option `reject`), spread over the run |
| Server metrics | `GET /api/diagnostics/performance` every 10 s |
| Background (full mode) | one chat-retention pass and one automatic backup with SQLite copies inside the server process, under the `retention` / `backup` performance contexts |

| Mode | History | Idle | Load | UI lanes | Streams |
| --- | --- | --- | --- | --- | --- |
| `quick` | 200 MiB | 15 s | 75 s | 12 | 24 |
| `full` | 3 GiB | 30 s | 540 s | 16 | 48 |

Every value can be overridden: `--seed --chats --delegations --decisions --open-decisions --todos
--workspaces --history-mb --idle-seconds --load-seconds --concurrency --streams
--boot-timeout-seconds` (default 180), `--server-log <file>` writes the full server output.

## Report

`--out` writes JSON (`schema: cretli-perf-bench-v2`): `routes` (client-side count, errors, status
codes, p50/p95/p99/max in ms), `server` (event-loop delay p99 and ELU of the 1 min window, heap,
RSS, distinct loop blocks grouped by attribution, storage queue depth maximum per priority and
the last dispatch-wait windows, the server route histogram), `workload` (requests, WebSocket
frames, Watcher tick decisions and agent starts, resolved cards, background jobs, failures),
`measured` and `budgets`, `sloViolations`, dataset counts, parameters and environment.
Server-side numbers come from the metrics described in [perf-slo.md](perf-slo.md).

SLO targets are imported from `lib/server-health/slo.js`: interactive p95 < 200 ms and p99 < 1 s,
`GET /api/health` p95 and p99 < 100 ms. A route without samples counts as a violation.

## Regression gate

`--compare before.json after.json`: exit code 1 when the p95 of any route got worse by **more than
20 % and more than 20 ms at the same time**, when its error rate increases, or when a route measured before has no samples after.
Error-rate comparisons use `errors / count` directly, without rounding or trusting the stored
`errorRate` field. Any increase fails even when p95 improves (fast failed requests cannot mask a
regression). Equal or decreasing error rates pass this check; an existing baseline with errors is
valid without `--enforce-slo`. The CLI identifies latency and error-rate regressions separately,
and the route table shows errors/count and the percentage.
SLO violations of `after` are always printed; they only change the exit code with `--enforce-slo`
(the baseline from before the fixes does not meet them). Phase B leaves compare two runs of their
own on the same machine; the committed baseline is a reference point, not a gate input across
machines.

## Exit codes and budgets

A run exits 0 only when every budget passes, the workload is complete (every WebSocket stream got
frames, every Watcher ticked, no agent started, full-mode background jobs succeeded, every route
has samples) and, with `--enforce-slo`, no SLO is violated; 1 otherwise; 2 when the run itself
failed. The budgets from the previous version still apply and can be overridden with
`--budget k=v,...`:

| Budget (upper bound) | Default | Measured from |
| --- | --- | --- |
| `boot_ms` | 60000 | spawn until `/api/health` reports `ready` |
| `idle_loop_p99_ms` | 200 | 1 min server-metrics window after the idle period |
| `idle_elu` | 0.25 | same window |
| `load_latency_p99_ms` | 1000 | client-side p99 of `GET /api/health` under load |
| `load_loop_p99_ms` | 500 | 1 min window at the end of the load phase |
| `load_error_rate` | 0.01 | failed / total requests over all routes |

A missing measurement counts as FAIL.

## Baseline

`docs/perf/baseline-quick.json`, `docs/perf/baseline-full.json` and the per-route tables in
[perf/baseline.md](perf/baseline.md) were measured on the code before the phase B fixes. Regenerate
with `--out` and `--table`.

## Tests

`node --test tests/perf-bench.test.js tests/perf-bench-generator.test.js tests/perf-bench-compare.test.js`
covers budgets and options, generator determinism and synthetic-only content, the ownership
refusals (CLI, generator and server entry), the regression gate thresholds and `--enforce-slo`,
and that the committed baselines cover every route.
