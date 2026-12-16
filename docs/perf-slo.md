# Continuous performance measurements

Settings → Connection → Performance and authenticated `GET /api/diagnostics/performance`
show the same process-local measurements as `operator_server_status` (`routes`,
`loop_blocks`, `storage_queue`). Data resets on process restart; no disk writes,
notifications or todos are added. Refresh the panel to take another snapshot.

Reporting targets in `lib/server-health/slo.js`:

| Measurement | Target |
| --- | --- |
| Interactive route p95 | < 200 ms |
| Interactive route p99 | < 1000 ms |
| `/api/health` | < 100 ms |
| Synchronous loop block | > 200 ms recorded |
| Loop incident | > 1000 ms |

These targets do not change Watcher safety thresholds or `evaluateLoadAlarms`.
Long polls remain visible but are excluded from interactive SLO comparisons.

Route keys use the HTTP method and Express route pattern, without query strings
or ids. Unmatched requests share `/unmatched`. Up to 300 keys plus `other` are
retained. Each route has log2 latency buckets in 60 slices for each of the 1, 5,
15 minute and 24 hour windows. Percentiles use the bucket upper bound, capped at
the observed maximum (up to 2× quantization). Window boundary uncertainty is at
most one slice: 1 s, 5 s, 15 s, 24 min respectively. Count, total time, maximum
and 5xx count use the same slices. The top 20 routes are ranked by 24 h total
time. This bounds memory independently of request count.

The last 200 synchronous callback blocks retain duration, completion timestamp,
route or background context, and a watchdog profile when one is available.
AsyncLocalStorage propagates route and named Watcher, retention, backup and
janitor contexts into asynchronous callbacks. Async waiting time is excluded. A 50 ms heartbeat also captures GC and microtask
starvation; overlapping callback and heartbeat measurements are merged.
Unknown contexts are explicitly marked `unknown`; this is callback attribution,
not an always-on CPU profiler. Watchdog profiles attach to a matching recent
block without counting the block again. Incident count lasts until restart.

Storage queue depth is live, aggregated over live worker hosts per priority.
Dispatch wait percentiles and final expirations/protected expiry retries use
1/5/15 minute histograms. Expirations do not add fake zero-latency dispatches.
The 24 h panel selection shows the 15 minute queue window. Heap and RSS are
current process byte counts.

Run `node --test tests/perf-route-histogram.test.js tests/perf-loop-block-attribution.test.js tests/perf-storage-queue-metrics.test.js tests/perf-status-surface.test.js` for focused regressions, including a million
histogram records with a ≤5 µs/record budget and fixed allocated slot count.
