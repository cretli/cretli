# Android Host Benchmark & Pool Diagnostics Report

Raw machine-readable data: [android-host-benchmark-report.json](android-host-benchmark-report.json).

## Environment

- **Timestamp:** `2026-12-15T22:04:32Z`
- **Host OS:** `linux 6.6.114.1-microsoft-standard-WSL2 x64`
- **Node.js:** `v22.23.4`
- **CPU:** 28 vCPU cores (initial load1m `4.73`; normalized load/core `16.9%`, not CPU utilization)
- **Host RAM:** `24,029 MB` total (`10,833 MB` available at start, `54.9%` used)
- **Disk free:** `205.7 GB`
- **KVM:** available (`/dev/kvm` R/W)
- **Android SDK:** `$ANDROID_SDK_ROOT`
- **AVD template:** Android 35 (`google_apis`, `x86_64`), `hw.ramSize=2G`, `hw.cpu.ncore=4`, `-gpu swiftshader_indirect`, `-no-snapshot-load -no-snapshot-save`, isolated temporary `ANDROID_AVD_HOME` in `/tmp`

## Variant Comparison (1, 2, 3 Emulators — Median of 3 Trials)

Safety headroom rule before each variant: `availableRamMb >= emulators × 3,600 MB + 1,200 MB` reserve (calibrated from the real measured ~3.5–4.0 GB host RAM footprint of one Android 35 emulator so the host is never forced into swap thrashing or OOM).

| Variant | Status | Cold start median (ms) | Reused start median (ms) | Time to screenshot median (ms) | Queue handoff median (ms) | Emulator RSS median (MB) | Host RAM delta median (MB) | Median trial peak host RAM (%) | Median trial peak load1m | Skip reason / Notes |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| **1 emulator** | Completed (3/3 trials) | **25,800** | **487** | **385** | **505** | **2,829.5** | **3,933** | **77.3%** | **7.15** | 100% reuse on re-acquire; 0 leftover processes after each trial |
| **2 emulators** | Skipped (RAM guard) | — | — | — | — | — | — | — | — | `availableRamMb=7,400 MB < 8,400 MB` (`2 × 3,600 MB + 1,200 MB` reserve) after variant 1; would breach 85% memory-pressure threshold |
| **3 emulators** | Skipped (RAM guard) | — | — | — | — | — | — | — | — | `availableRamMb=7,401 MB < 12,000 MB` (`3 × 3,600 MB + 1,200 MB` reserve); 3 × ~3.6 GB exceeds available host RAM |

### Variant 1 Individual Trials

| Trial | Cold start (ms) | Reused start (ms) | Screenshot (ms) | Queue handoff (ms) | Emulator RSS (MB) | Host RAM delta (MB) | Peak RAM (%) | Peak load1m | Leftover procs |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 45,976 | 487 | 326 | 484 | 3,486.7 | 3,933 | 71.3% | 5.48 | 0 |
| 2 | 19,742 | 431 | 385 | 505 | 2,829.5 | 4,076 | 77.3% | 7.15 | 0 |
| 3 | 25,800 | 649 | 469 | 735 | 2,797.1 | 3,215 | 80.3% | 10.84 | 0 |

## Real Cancel-During-Starting Verification

- Triggered `AbortController.abort()` 2.5 s into a live KVM emulator cold boot via `pool.acquire`.
- Result: `cancelCode: "acquire-cancelled"`, `elapsedMs: 3,756 ms`, `procsBeforeCancel: 1`, `procsAfterCancelCount: 0`, `cleanAfterCancel: true`, `leasesRemaining: 0`.
- Post-benchmark host check: `0` remaining `cretli-bench` / `qemu-system` processes.

## Clean-Environment Snapshots Assessment

- Snapshots are unavailable in production; all starts use `-no-snapshot-load -no-snapshot-save`. The settings switch has been removed and enabling the legacy flag is rejected.
- The experimental policy helper checks a SHA-256 **metadata fingerprint** (`sysdir`, ABI and `source.properties`), not `system.img` bytes. Its JSON flags cannot establish clean userdata.
- Activation requires a trusted clean lifecycle, image validation and runtime cold retry. No snapshot with user/project data is imported or shared. Warm reuse already provides the measured repeat performance.

## Measurement Limitations

- Single Linux/WSL2 host with KVM (`28 vCPU`, `24 GB RAM`) running headless `swiftshader_indirect` Android 35 AVDs in an isolated `/tmp` `ANDROID_AVD_HOME`.
- Cold start covers process spawn, `sys.boot_completed=1`, and `pm path android` readiness with `-no-snapshot-load -no-snapshot-save`.
- Screenshot timing measures `adb exec-out screencap -p` through the shared ADB scheduler on ready emulators (without app build/install overhead).
- Clean-environment snapshots were assessed in unit tests but are unavailable in production; the host benchmark used cold boot.
- Concurrent host workload on the WSL2 VM reduced available RAM from `10.8 GB` to `7.4 GB` after variant 1, triggering the documented safety skip for variants 2 and 3.

## CPU supplement and timing semantics

Historical raw trials above remain unchanged: they contain host load averages and raw ticks, not measured emulator CPU percentages. Median trial peaks are 77.3% RAM and 7.15 load1m; maxima across trials are 80.3% and 10.84.

A separate isolated one-AVD run is recorded in [android-host-cpu-supplement.json](android-host-cpu-supplement.json). It is not assigned to the historical trials. Linux `getconf CLK_TCK` supplies USER_HZ; percentages use tick differences divided by USER_HZ and monotonic sample seconds (100% = one logical core). First samples have no percentage. PID start times guard recycling; exited/unobserved processes can make tree totals conservative.

Repeat with an already installed SDK/image (no license acceptance, production registry or credentials):

```sh
ANDROID_SDK_ROOT=/path/to/sdk node scripts/android-host-benchmark.mjs --cpu-only
ANDROID_SDK_ROOT=/path/to/sdk node scripts/android-host-benchmark.mjs
```

The full script emits three trials per admitted variant or a RAM skip reason, with raw CPU samples and cleanup records. It creates fresh temporary AVD config/userdata. It does not reconstruct the original benchmark script. Queue wait is reported separately from reused instance acquisition. Production `coldStartMs` now begins before `emu.start`; `reusedStartMs` begins at resource selection after queue waiting.

Supplement recorded at 2026-12-15T22:28Z: USER_HZ=100, three intervals of 1004.77 / 1004.48 / 1004.63 ms yield emulator CPU 522.51 / 467.90 / 430.01% (one core=100%), RSS 3564.7 / 3571.0 / 3571.1 MB. Cold readiness 24891.51 ms; reused acquisition 381.04 ms; these are a single supplemental run, not three-trial medians. `remaining: []` after cleanup. The earlier preliminary CPU probe returned only null values and is excluded from this artifact.
