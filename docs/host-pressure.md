# Host memory pressure

The executor memory guard also controls admission to the Android pool, the
managed Gradle queue, new Watcher cycles and new delegations. Existing work
continues. The Linux sampler uses effective available memory (including cgroup
limits), full memory PSI averaged over ten seconds and swap occupancy. Pressure
is sampled on demand at most once per second. A less restrictive level takes
effect at least 15 seconds after the last sample at the previous level.

| Available on a 64 GiB host | Alternative PSI trigger | Admission |
| --- | --- | --- |
| Below 16 GiB | 1%, or 0.5% with swap over 95% occupied | One build |
| Below 10 GiB | 5% | Queue managed builds and pool requests for new emulators |
| Below 6 GiB | 20% | Also queue new delegations and defer Watcher starts |

The strongest trigger wins. Memory thresholds scale down proportionally on
smaller hosts. Normal managed build concurrency is capped at two and respects
a lower Android pool setting. Existing cancellation, queue capacity and timeout
limits still apply. Direct emulator starts can return HTTP 503 under pressure.
The authenticated header gauge shows managed Android queue counts. Its needle
and colour follow the higher of memory pressure and CPU load per core. CPU load
does not affect admission, so on its own it never reaches the critical zone. RSS totals
can count shared pages multiple times.

## Separate memory groups for agents

With `Delegate=yes` and `DelegateSubgroup=main` in the systemd unit (254+, set
in new units), the server and its supervisor stay in the `main` cgroup. Every
agent, shell, verification run, OpenCode server, emulator and managed Gradle
build moves to its own `work/<n>` group:

- One group may use 25% of host memory. Beyond that, the kernel kills the
  largest process of that group only. `CRETLI_AGENT_MEMORY_MAX_MB` sets another
  limit; `0` turns the isolation off.
- All groups together are slowed down at 65% and limited at 75%.
- `main` gets ten times the CPU weight and a `memory.low` protection of 10%.
  The protection only counts against processes outside the service when the
  parent slices also have `MemoryLow`.

A Gradle daemon belongs to the group of the agent that started it. For an
existing unit, add both lines in a drop-in, run `systemctl --user daemon-reload`
and restart the service. A restart from Cretli alone does not apply them.

## Keep `/tmp` off RAM

Builds and tests leave gigabytes in `/tmp`. When it is a `tmpfs`, those files
occupy memory and swap. On a build host with an SSD, prefer `/tmp` on disk.

## Optional Linux Gradle integration

Copy `scripts/cretli-pressure.init.gradle` into the Gradle user home's
`init.d/` directory. Remove that copy to disable the integration. It only
activates for Gradle invocations inheriting `CRETLI_SUPERVISOR_PID`. It
coordinates top-level builds across projects sharing that home through two
file locks. It limits the requested worker count to four during initialization.
Its independent admission check uses host MemAvailable and PSI every two
seconds. It does not depend on the Node process or the executor guard setting.
A daemon can already be running while waiting. This is not a JVM memory cap.
Configuration cache hits check the lock before task execution. Direct shell
builds do not contribute to the managed queue counters.

## Search recovery

An unexpected index worker exit triggers a replacement after five seconds.
Repeated failures double the delay up to two minutes. Restore pauses and
high pressure defer the replacement. Closing the service cancels scheduled
recovery. The replacement reopens the existing index and runs the normal
reconciliation sweep.
