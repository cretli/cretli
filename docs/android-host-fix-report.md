# Android host performance fix report

This report records the stage 9 implementation and its review follow-up. The benchmark raw trials in `android-host-benchmark-report.json` are preserved. The separate CPU supplement is one additional isolated AVD run, not a three-trial median.

## Findings resolved before the review follow-up

| Finding | Status | Production behavior and evidence |
|---|---|---|
| R1A1-F1 | Fixed | Pool allocation rolls back a freshly started generation after cancellation, timeout, lease failure, or activity failure. It checks generation, pin, lease, activity, and Live ownership before stopping it. Focused delayed-start tests assert no remaining process or lease. |
| R1A1-F2 | Fixed on Linux | Build cancellation stops the private process group even after its launcher exits. PID start ticks protect against reuse, and pipe teardown lets the promise settle. Real descendant tests cover abort and timeout. The later no-`/proc` gap is R1A2-N2. |
| R1A1-F3 | Fixed | Process diagnostics filter by project access and visible running emulators. A two-project test checks isolation. |
| R1A1-F4 | Fixed | Production always uses cold boot flags. Legacy snapshot `true` normalizes to `false`; PATCH rejects activation. |
| R1A1-F5 | Fixed | A failed pool-settings load disables save, preventing default limits from overwriting stored settings. |
| R1A1-F6 | Fixed | Server SIGINT/SIGTERM calls `stopAndroidBuilds`, stopping only private build groups. A real SIGTERM test checks the descendant. |
| R1A1-F7 | Fixed | CPU percentage uses monotonic elapsed time and per-PID tick deltas, with process start ticks to detect recycling. |
| R1A1-F8 | Fixed | Regression tests cover start cancellation, exited build launcher, project isolation, and settings PATCH authorization. |
| R1A1-F9 | Fixed | Saving higher Gradle limits pumps the queue without a manual scheduler call. |
| R1A1-F10 | Fixed | AVD and Gradle queue limits are configurable in the UI and server settings. |
| R1A1-F11 | Fixed | MCP deploy passes cancellation through the build and ADB queues. The later profile-restore gap is R1A2-N1. |
| R1A1-F12 | Fixed | Snapshot status uses translated UI strings. |
| R1A1-F13 | Fixed | Cold, reuse, and queue timing semantics are distinct; benchmark wording distinguishes median trial peaks from maxima. A repeatable isolated benchmark script is included. |
| R1A1-F14 | Fixed | Snapshot loading cannot be activated. A trusted clean lifecycle and verified cold fallback would be required before future activation. |

## Review follow-up

| Finding | Status | Change |
|---|---|---|
| R1A2-N1 | Fixed | Profile restoration after an aborted MCP deploy omits only the aborted signal. Lease, allocation, generation, project-access, chat-state, and human-epoch guards still apply. The actual MCP deploy test aborts during activity launch after profile mutation, checks restoration and lease release, and checks that a lost lease prevents restoration before a successor acquires the device. |
| R1A2-N2 | Fixed | On POSIX without `/proc`, cancellation can signal the private group while the launcher is still alive. Linux start-tick protection and the exited-launcher path remain. Real-process tests simulate missing `/proc` for abort, timeout, and shutdown and verify the Gradle slot is freed. |
| R1A2-N3 | Fixed | The pool guide states that snapshot activation is unavailable. The unused activation translation key is removed from English, Polish, and both i18n snapshots. |
| R1A2-N4 | Fixed | Public benchmark files use `$ANDROID_SDK_ROOT` instead of a private home path. This report is in English. |

## Measurements and limits

Three historical KVM trials for one Android 35 emulator have medians of 25,800 ms cold start, 487 ms reused acquisition, 385 ms screenshot, 505 ms queue handoff, 2,829.5 MB emulator RSS, 3,933 MB host RAM delta, 77.3% peak host RAM per trial, and 7.15 peak load1m per trial. Each trial left zero processes. Variants with two and three emulators were skipped by the recorded RAM guard at 7,400 and 7,401 MB available, respectively. Raw values and skip reasons remain in the benchmark report.

The separate CPU supplement measured one isolated AVD run: three approximately one-second intervals yielded 522.51%, 467.90%, and 430.01% emulator CPU (100% equals one logical core). RSS was 3,564.7, 3,571.0, and 3,571.1 MB. Cold readiness was 24,891.51 ms and reused acquisition 381.04 ms. Cleanup recorded `remaining: []`. These observations are not merged into the historical three trials.

Production snapshots remain unavailable: starts use `-no-snapshot-load -no-snapshot-save`, the UI has no activation control, legacy `true` normalizes to `false`, and PATCH `true` is rejected. No snapshot containing project or user data is shared.

The initial fix pass recorded focused Android tests, changed-file ESLint, i18n dictionary and snapshot checks, and `git diff --check` as passing. Its global typecheck failed on a known DeepSeek baseline outside this leaf; the baseline thresholds were not changed. The N1/N2/N3 follow-up verification is reported in the delegated final report rather than represented as a new benchmark. Browser UI acceptance and a real shared Gradle daemon remain separate post-integration follow-ups.
