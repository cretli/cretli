# Android in Devices

Devices → Android shows authorized transports already connected to the Cretli
host's ADB server. Select the project folder with the existing workspace picker,
then select a device, refresh discovery or request a screenshot. USB, Wi-Fi and
ADB mDNS serials are supported. Offline and unauthorized devices are omitted.
Wireless Debugging pairing is handled through the owner-only pairing API (see
[Pairing](#pairing)); pairing codes and QR passwords stay in memory only and are
never persisted. ADB device availability is host-wide, not a per-project registry.

The panel resolves ADB using the existing Devices setting (`devicesAdbPath`),
`CRETLI_ADB_PATH`, then the SDK under `ANDROID_HOME`, `ANDROID_SDK_ROOT` or
`~/Android/Sdk`, then `adb` on PATH. The existing Devices status probe keeps its
own resolution behavior. The server does not source shell environment files.

The API requires the existing authenticated session and explicit workspace scope
through `workspaceScopeMiddleware`; screenshot POSTs also require session CSRF.
Widgets and MCP integrations cannot access these routes. No global workspace
selection fallback is used. Routes:

- `GET /api/devices/android/active?workspaceFolder=...`
- `POST /api/devices/android/screenshot?workspaceFolder=...`, JSON `{ "serial": "..." }`

Only fixed `devices -l` and `-s SERIAL exec-out screencap -p` argv are executed,
without a shell. Before each capture, discovery must still contain the exact
validated serial as authorized. No command, binary or extra args come from the
request. Discovery has an 8 s / 256 KiB limit; capture has a 15 s / 12 MiB limit.
Discovery and capture are read-only and share the global limit of the device
scheduler (see [Leases and concurrency](#leases-and-concurrency)): at most
eight ADB operations run at once, further callers wait in a bounded queue and
receive `android-busy` (429) when it is full. The service checks PNG headers and bounded
dimensions (8192 per side, 16 million pixels). Errors expose stable codes, not
ADB stderr. Responses are `no-store`. Screenshots stay in memory, and object URLs
are released on refresh, device/project changes or component removal. The
client drops stale results, aborts old requests, and uses a 25 s request deadline.

## Panel scope and next stage

Project choice uses the existing workspace picker. The panel supports an
on-demand still preview, live frames, touch/keyboard control and emulator
lifecycle controls. Automatic build/deploy and dedicated Android build/run/logcat
actions are outside this panel. Existing Tasks remain usable independently. In a project such as my-app,
`Android: build debug APK`, `Android: build and run on phone` and
`Android: phone logs` call `scripts/android-dev.sh`, which sources its own JDK/SDK
environment. Task device selection is separate: the script accepts a serial,
uses `ANDROID_SERIAL`, or requires exactly one authorized phone. Selecting a
device in this panel does not change Tasks environment or project files.
Integrating that selection with task execution is a separate next stage.

## Focused verification

Run from the Cretli repository:

```sh
node --test tests/android-devices.test.js tests/android-routes.test.js tests/android-panel-state.test.js tests/devices-panel-static.test.js tests/devices-panel.test.js tests/devices-routes.test.js tests/i18n-dictionaries.test.js
npm run lint
npm run typecheck
bundle=$(node scripts/build-android-panel-test.mjs)
CRETLI_ANDROID_UI_BUNDLE="$bundle" node --test tests/android-ui.test.js
```

The build writes only to a fresh OS temporary directory. UI tests create an
isolated local Express server and auth store plus a test Chromium instance; they
never start/restart production Cretli. The normal UI run uses two fake devices to
exercise selection, while fake emulator and live services exercise lifecycle,
frames and input. Real emulator/device smoke checks remain manual after
integration. Captures are decoded in the browser without saving a phone PNG.
The UI test is skipped in ordinary test runs unless the bundle path is supplied.
Production activation requires the usual frontend build and server code reload,
which are outside this task's no-production-restart constraint.

## Emulator

The emulator controls use the host Android SDK from `ANDROID_HOME`, then
`ANDROID_SDK_ROOT`, then `~/Android/Sdk`. Install the emulator and create an AVD
with `scripts/android-emulator-setup.sh [AVD_NAME]`; the script uses sdkmanager
and avdmanager without sudo. A Linux host should expose `/dev/kvm` as readable
and writable by the Cretli service user. If it does not, status reports
`kvm-denied` and suggests that an administrator add the user to the `kvm` group
and start a new login session.

The API lists available AVDs and starts headless instances with software
rendering. The panel routes and the MCP tools share one emulator registry
(`getAndroidEmulatorService()` in `lib/android/emulator.js`), so limits and
reservations hold across both entry points.

**Reservation.** `start` validates the AVD name and, in one synchronous step,
reserves the AVD and an instance slot before any await. Two simultaneous
requests for the same AVD start at most one emulator (the other gets
`already-running`, 409). The port is chosen from fresh ADB state and the
registry, and the reservation is released on every error, so a failed start
(`emulator-missing`, `kvm-denied`, `adb-unavailable`, `avd-not-found`,
`emulator-limit`, spawn failure) leaves no stuck slot or port. A record whose
process exited is dropped before the next start, without a `status()` call, so
its port can be reused.

**Limit and pool settings.** Host pool policy is configured under `androidPool`
in server settings (`lib/android/pool-settings.js`, editable in Settings → Devices → Android),
with trial defaults: `maxEmulators: 2` (1–8), `minEmulators: 0` (0–`maxEmulators`),
`autoLeaseMinutes: 10` (1–30), `queueTimeoutMinutes: 5` (1–60),
`idleShutdownMinutes: 30` (1–240), `maxGradleBuilds: 1` (1–4), `maxAdbOps: 8` (1–32),
`maxAvdQueue: 16` (1–64), `memoryPressurePercent: 85` (50–98),
`pressureIdleShutdownMinutes: 5` (1–`idleShutdownMinutes`), and
`cleanSnapshotsEnabled: false` (snapshot activation is unavailable). Lowering any limit
never preempts an active lease, stops a pinned or foreign/external emulator, or
interrupts a running build/test; it only gates new starts.

**Separate bounded queues & host diagnostics.** Gradle builds (`lib/android/gradle-queue.js`),
AVD pool allocation (`lib/android/pool.js`), and ADB operations (`lib/android/device-lease.js`)
run in three independent bounded queues so heavy builds never block ADB captures or AVD
checks. `GET /api/devices/android/emulator/status` exposes `diagnostics` (host RAM/CPU,
memory-pressure state, cold/reused start and screenshot timings, reuse rate, queue counters,
cancellation counts, and snapshot fallback status) and `poolSettings`. Under host memory
pressure (`usedRamPercent >= memoryPressurePercent`), `sweepIdle` applies the shorter
`pressureIdleShutdownMinutes` cutoff while still preserving leased, active, live-open,
pinned, uncertain, and external/manual emulators.

**Clean-environment snapshots (assessment only).** Production snapshot loading is
unavailable; all starts use `-no-snapshot-load -no-snapshot-save`. The UI has no
activation switch and settings reject `cleanSnapshotsEnabled: true`. Experimental
metadata checks in `snapshot-policy.js` do not prove userdata cleanliness and do
not hash `system.img`. Activation needs a trusted clean lifecycle and a tested
runtime cold fallback; user/project snapshots are never imported or shared.

Managed process CPU percentages use tick deltas, explicit USER_HZ and a monotonic
sample period (100% is one logical core). The first sample is null; host loadavg
is a separate metric. Diagnostics only expose processes accessible to the project.
`coldStartMs` includes `emu.start`; reuse timing excludes queue wait.

See [Android Host Benchmark & Pool Diagnostics Report](android-host-benchmark-report.md)
for real KVM host measurements (1/2/3 emulator variants, 3-trial medians, memory limits, and
cancel-during-starting zero-orphan verification).

At most `maxEmulators` instances may be
starting or running. The count is the union of every emulator transport ADB
reports (any state, including offline), instances Cretli is still booting and
reservations in flight; one instance is never counted twice. If ADB cannot be
queried, `start` fails closed with `adb-unavailable` (503) because external
emulators may be hidden.

**Project isolation of managed AVDs.** Managed emulators started or claimed for
a project keep a persistent project binding (`project`, `moduleId`,
`avdBindings`) in `data/android-emulators.json` (version 2; version 1 records
remain readable) across lease releases and server restarts. Every server entry
point — REST (`emulator/*`, `active`, `screenshot`, `live/*`), MCP
(`android_devices`, `android_fleet`, `android_*`), Live (`control` and
`observe`), and test runs (`pool` and explicit serials) — verifies the caller's
project before returning metadata, screenshots, logs, control, or installs,
without exposing owner details. A dirty managed AVD is never moved to another
project; use a separate AVD or a verified clean profile (`clean_profile` /
`markAvdClean`). Uncertain or corrupt persisted assignments fail closed with
`emulator-assignment-uncertain` (403) and block both access and automatic idle
shutdown. External/manual emulators and physical phones keep their existing
rules. Isolation applies to Cretli operations and does not restrict direct host
ADB access.

**Pinning and idle shutdown.** Control exclusivity (`device-lease.js`) is
separate from process lifetime. Idle time on a managed emulator counts from the
later of the end of its last active operation or the release/expiry of its last
lease. Status and fleet polling (`emulator/status`, `active`, `fleet`,
`android_devices`, `android_fleet`) never extends lifetime or leases. An open
Live session (both `control` and `observe`), an active operation, any active
lease (`mcp:*`, `test-run:*`, `live:*`, `pairing:*`), `minEmulators`, an
uncertain assignment, or a pin (`POST /api/devices/android/emulator/pin` or
`android_acquire { serial, pin }`) protects the process from shutdown; pinning
never grants or holds a control lease. At `idleShutdownMinutes` (default 30
min), the service atomically checks fail-closed process identity (`stillOwned`),
activity, lease owner, open Live sessions, pin, and assignment certainty, marks
the record `closing` synchronously, and stops only that managed instance (never
external/manual processes). In a race between `android_acquire` and idle
closing, only two outcomes occur: either acquire wins and the process stays
assigned, or closing wins and the caller waits until a fresh ready instance is
started.

**Origin.** Every running instance in `status` (and in `android_devices` /
`android_fleet` emulator rows) has an `origin`: `managed` (spawned by this
server, or re-verified after a restart), `manual` (an emulator process of this
host that Cretli did not spawn) or `external` (an ADB transport with no local
process we can see). Only managed instances can be stopped; `stop` of a manual
or external serial answers `emulator-not-managed` (403) and never runs
`adb emu kill` or signals a process. A serial alone never proves ownership.

**Readiness.** `status` reports `emulatorAvailable`, `kvm` and per instance
`bootCompleted`, `packageManagerReady` (`pm path android`) and `ready` (both).
Install and test steps should wait for `ready`, not only for the boot flag.
`start` itself refuses with `emulator-missing` or `kvm-denied` (Linux) before
spawning.

**Restart.** Managed instances are persisted in `data/android-emulators.json`
(PID, process start time, port, AVD, session id). After a server restart a
record is re-adopted as managed only when the process still exists, its start
time matches (PID reuse), its command line has the same `-avd` and `-port`, and
ADB reports the same AVD name for the serial; otherwise it is dropped and the
instance is treated as manual or external. Stop uses `adb emu kill`, with a
SIGTERM fallback only for a PID verified this way. A Cretli systemd service
restart can terminate child processes, including an emulator started by Cretli;
start the emulator again after restarting the service. Emulator output is kept
in a bounded in-memory tail while the process is known to this server.

- `GET /api/devices/android/emulator/status?workspaceFolder=...` (includes workspace-scoped `queue` status; hides foreign-project managed instances)
- `POST /api/devices/android/emulator/start?workspaceFolder=...`, JSON `{ "avd": "Pixel_9", "moduleId"?: "...", "cleanProfile"?: false }`
- `POST /api/devices/android/emulator/stop?workspaceFolder=...`, JSON `{ "serial": "emulator-5554" }`; enforces project isolation and runs under the shared device lease (`device-busy`, 409, when a test run, MCP chat or live session holds it)
- `POST /api/devices/android/emulator/rotate?workspaceFolder=...`, JSON `{ "serial": "emulator-5554" }`; enforces project isolation, sends the emulator console `rotate` command (90 degrees clockwise), and rejects physical-device serials.
- `POST /api/devices/android/emulator/pin?workspaceFolder=...`, JSON `{ "serial": "emulator-5554", "pinned": true }`; owner-only, protects a managed instance from idle shutdown without taking a control lease.

All routes require an authenticated owner session and explicit workspace scope;
POST requests require CSRF. Widget and MCP callers are rejected. Responses use
`Cache-Control: no-store`.

## Live preview and control API

The Devices → Android panel provides AVD lifecycle controls and connects a
selected ADB device to the live API. It polls emulator boot state, refreshes the
frame independently of input, and stops its lease when the panel is hidden,
removed, the workspace changes, or the selected device changes. Input remains
disabled until the user explicitly enables device control. On reconnect, a new
lease is created; image quality is selected before connecting and FPS controls
the browser polling interval. The panel reuses desktop gesture normalization
for pinch zoom, swipe and local viewport scaling.

When an emulator is selected and device control is enabled, the panel offers a
rotate action. It uses the separate emulator API rather than live key input, so
the action is unavailable for physical-device serials. Device navigation keys
and ASCII text are sent through the live input route.

The live API supports every currently authorized ADB transport, including USB
phones and emulators. All endpoints are POSTs under
`/api/devices/android/live/`, with explicit workspace scope, a real signed-in
browser owner session and session CSRF. Widget/MCP callers are rejected. Session
ids are random secrets carried in JSON bodies, never in URLs. Every live response
uses `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.

- `start`: `{ "serial": "usb123", "quality": "medium", "mode": "control" }` returns
  `{ "ok": true, "id": "...", "serial": "usb123", "quality": "medium", "mode": "control", "expiresInMs": 1800000 }`.
  `mode` is `control` (default) or `observe`. A control session takes the
  device lease `live:<id>` and fails with `device-busy` (409, plus the holder
  type) while an MCP chat or a test run holds the device. An `observe` session
  takes no lease, may run during a foreign lease and only receives frames:
  `control` and `input` return `observer-read-only` (403). At most one observer
  per device.
  Quality is fixed for the session: low = 960 px / q45, medium = 1280 px / q65,
  high = 1920 px / q82 on the longer side, without enlargement.
- `frame`: `{ "id": "..." }` returns JPEG, or HTTP 204 when the raw frame hash
  has not changed. Both responses include `X-Android-Width`, `X-Android-Height`
  (native pixels) and `X-Android-Orientation` (`portrait` or `landscape`).
- `control`: `{ "id": "...", "enabled": true }` explicitly enables input;
  every session starts with control disabled. Use `false` to disable it.
- `input`: `{ "id": "...", "event": { "type": "tap", "x": 0.5, "y": 0.5 } }`.
  Supported events are `tap {x,y}`, `swipe {x1,y1,x2,y2,durationMs}`,
  `hold {x,y,ms}`, `key {code}` and `text {text}`.
- `events`: `{ "id": "...", "after": 0 }` returns `{ "ok": true, "events": [...] }`
  with what happened on the device since `after` (the last `seq` the view has seen).
  Works for control and observe sessions. Without news the request waits up to 8 s;
  a newer request of the same session ends the older one. Only actions of the
  session's own project and lifetime are returned, also on a phone shared by projects.
  This request never prolongs the session or its lease.
- `stop`: `{ "id": "..." }` releases the session and aborts active ADB commands.

Only one control session may reserve a device, including while its start is
pending (plus one observer).
Sessions expire after 15 seconds without a request or 30 minutes total; start a
new session to reconnect. Unknown, expired and foreign-owner ids return
`session-expired` (410). A disconnected/unauthorized device returns
`device-not-active` (409) and releases the session. ADB or encoding errors also
release it. Stop the old session when changing device/workspace or removing the
panel. The client should serialize requests per lane and ignore stale responses.

One frame and one input operation can run concurrently per session. A second
operation in the same lane returns `android-busy` (409), so requests cannot
build an unbounded queue. Input does not wait for image capture/encoding.
Discovery is rechecked before capture and input. Raw `exec-out screencap` output
must have a 12- or 16-byte header with packed RGBA (format 1), bounded by the
same 12 MiB, 8192-per-side and 16-million-pixel limits as still captures. JPEGs
and raw pixels remain in memory; no screenshots are persisted.

Touch coordinates are finite numbers in [0,1] relative to the latest returned
frame. They map to [0,width-1] and [0,height-1], including landscape frames;
ADB screencap already reflects display rotation. Fetch a frame before touch
input (`frame-required`, 409), and refresh geometry after a display rotation.
Swipe/hold durations are integers from 1 to 3000 ms. Allowed numeric keycodes:
HOME 3, BACK 4, APP_SWITCH 187, ENTER 66, DEL 67, TAB 61, ESCAPE 111,
DPAD_UP/DOWN/LEFT/RIGHT/CENTER 19–23, VOLUME_UP/DOWN 24–25, POWER 26, MENU 82.
Text is 1–512 printable ASCII characters; non-ASCII and control characters
(including newlines) return `text-unsupported` (400). Spaces become `%s` for
Android input. The entire text argument is single-quoted with embedded quotes
escaped for the remote shell, including shell metacharacters. This inherits
Android `input text` limitations; no Unicode keyboard injection is attempted.

### Actions shown over the picture

`lib/android/action-events.js` is the only schema for device actions:
`{ seq, action, ts, serial, actor, chatId?, tool, kind, phase, point?, from?, to?, box?, orientation?, durationMs?, code?, length?, error? }`.
`actor` is `agent`, `human` or `test`; `kind` is `tap`, `swipe`, `hold`, `key`, `text`,
`scroll` or `wait`; `phase` is `start`, then `result` or `error` with the same `action`.
Coordinates are fractions of the native screen. Typed text is never stored, only its
length. The log is in memory: at most 100 events per serial, for 60 seconds.

Events come from `android_tap` (coordinates and refs), `android_fill`, `android_scroll`,
`android_swipe`, `android_key`, `android_text`, human
input in the live view, and flow steps of tests and `android_scenario`. Nothing else is
visible: raw `adb`, instrumentation tests, monkey, installs and app launches do not
appear, and touches on the phone itself are not reported. A tap has no marker until the
screen size is known from a screenshot or a live frame.

The live view draws a frame around the picture: green for an agent or a test, blue for
a human, yellow while an action waits for approval, a queue or a test condition, and
red for 5 seconds after an error. It fades 3 seconds after the last action, and plain
observation has no frame. Taps, holds, swipes, the target element and a short label are
drawn as page elements, so they never enter frames or screenshots. **Demo mode** (per
browser) slows the markers and keeps labels longer; it never delays ADB.
`prefers-reduced-motion` turns the animations off.

Focused server verification:

```sh
node --test tests/android-live.test.js tests/android-action-events.test.js tests/android-routes.test.js tests/android-devices.test.js
npm run lint
npm run typecheck
```

Tests use bounded fake ADB transports plus real sharp JPEG encoding. They do
not replace the parent acceptance smoke on a prepared AVD: start, boot, frames,
tap/swipe/text, disconnect and stop. That smoke requires an available SDK/AVD
and KVM access on Linux.
# Publishing APK builds

For private LAN or VPN installation links, see [APK publishing](apk-publishing.md).

## Android MCP tools

Workspace chat agents can use `android_*` tools to list the host's devices and
AVDs, start or stop an emulator, capture a temporary PNG, send pixel-based tap
and swipe input, send an allowlisted key or printable ASCII text, install an APK,
launch or stop an app, and read bounded logcat output. These tools call the
Android services directly and do not expose HTTP routes or arbitrary shell
commands. APK installation resolves both workspace and APK through `realpath`,
requires the APK to remain inside the calling chat workspace, and limits it to
512 MiB. Screenshots are private per-chat files under the OS temporary directory;
the newest 12 are retained.

Every tool that takes a serial passes the [fleet access policy](#access-policy)
first: external/manual emulators and managed emulators bound to the chat's
project are allowed (foreign-project managed AVDs are rejected with
`device-not-in-pool`, 403, without leaking owner details; uncertain assignments
return `emulator-assignment-uncertain`, 403), and a physical device is allowed
only when it is a test pool member of the chat's workspace that is not in human
use. `android_devices` lists accessible emulators and connected pool members;
`android_fleet` is the read-only fleet view (profiles, facts, pool and
`personal` flags, release window, human use classification, lease holder type,
`offline` / `tcpip-lost`), including unregistered physical transports that can
never be driven and omitting foreign-project managed emulators.

`android_acquire` selects an emulator in priority order — (1) a running
compatible managed instance of this module, (2) a free isolated compatible
instance, (3) starting a compatible AVD up to `maxEmulators` — and acquires the
shared `mcp:<chatId>` lease directly in `lib/android/device-lease.js` (no second
lock; default 10 min, auto-renewed on this chat's own active operations).
Repeating `android_acquire` for the same target is idempotent and returns the
current allocation without shortening a longer explicit `android_lease` (up to
30 min). When all compatible instances or pool slots are busy, `android_acquire`
waits in a FIFO queue (default 5 min timeout, `acquire-timeout` 408) with
`queue_status: true` position inspection, `cancel: true` cancellation,
anti-starvation (blocking queue-jumping and reclaiming an idle unpinned unleased
managed slot after repeated skips or half the wait timeout), and automatic
cleanup if the chat is deleted/lost. `android_release` releases only the
caller's current allocation after checking `allocation_id` and instance
`generation`, so a late release never harms a newer lease or reused serial.

Device-changing tools (tap, swipe, key, text, install, launch, stop app,
emulator stop — managed instances only) run under the chat's lease
`mcp:<chatId>` (taken for the call, or kept by `android_acquire` /
`android_lease`) and the shared per-device slot. Losing an explicit lease
(expiry, chat loss, or instance generation change on serial reuse) blocks
further control commands from that chat with `lease-lost` (409) until it
re-acquires. Read-only previews (`android_screenshot`, `android_logcat`, Live
`observe`) never take or renew a foreign lease and leave an existing lease to
its owner; only the owner's own active operations auto-renew its lease.
`android_install` requires the chat to hold its own lease first
(`lease-required`, 409), so an APK is never replaced in the middle of another
test. `android_lease { serial, minutes ≤ 30 }` takes or renews the lease
without shortening a longer existing own deadline, and
`android_lease { serial, release: true }` releases it. MCP can never open a
human-release window on a personal phone. Tool input is validated and ADB is
always started with fixed argv and `shell: false`. To stay within the MCP
bridge's 64-character tool name limit, emulator lifecycle calls are exposed as
`android_emu_start` and `android_emu_stop` (with the long spellings accepted as
aliases).

### Removing a fleet entry from MCP (consent card)

`android_fleet_del { id }` (registry id from `android_fleet`) is the only fleet
management tool for agents and is registered as mutating. It never deletes by
itself: it raises an `android_device_remove` consent card in the chat (needs a
connected Cretli UI; headless chats get `consent-unavailable`). The card answers
are exactly `approve` | `deny` (never `once`/`session`, and approving never opens
a human-release window). The human answers through the owner-only
`POST /api/devices/android/remove-consents/:consentId` (browser owner session +
CSRF + matching `chatId`; widget, MCP and agent sessions get 403). On `approve`
the registry calls `fleet.remove(id, { workspace })` with the workspace recorded
from the MCP session at card creation, never from the request. `fleet.remove`
re-checks everything at approval time: the entry must be a registered
`android/adb-wifi` entry visible to that workspace, and no lease may be held on
its transport serial or on any USB/mDNS alias of the same phone (matching
hardware serial; an entry without a known hardware serial is blocked by any alias
lease), so a lease taken while the card was pending yields `device-busy` (409)
and the entry stays. The tool result is `removed`, or an error: `device-remove-denied`
(denied or expired, do not retry unless asked), `consent-pending` (card still
open), `consent-limit` (5 cards per chat), `device-busy`, `device-not-found`.
Pairing and editing (address update, pool, privacy) stay owner-only; MCP has no
pairing path.

### Waiting for one device (`android_wait_dev`)

A bounded, read-only wait for one device instead of polling `android_fleet`. It
belongs to GUI Use: without `CRETLI_GUI_USE_ENABLED=1` it answers
`feature-disabled` before any device work; apart from `android_read` /
`android_find`, the [ref actions](#acting-on-a-ref-android_tap-android_fill-android_wait-android_scroll)
and the APK preflight, the other `android_*` tools do not read the flag. (`android_wait_device` would exceed the 64-character bridge tool
name limit.)

Arguments: exactly one of `serial` (exact adb serial) or `id` (registry id from
`android_fleet`); `need` (`screen`, default, or `background` for install and
lease work that does not need a free screen); `timeout_ms` (0-25000, default
20000; 0 observes once within a budget of 2000 ms; a positive value is a strict bound
of the whole call, including the first observation, even when ADB hangs; call
again to wait longer. When no observation finished in time the result is
`probe-failed` / `observation-timeout`); `request_id`; `cancel: true`
(cancels this chat's waits, or only the one with `request_id`). An aborted MCP
request ends the wait as well. At most 8 waits per chat run at once
(`wait-limit`, 429).

The wait takes and renews no lease, raises no consent card, runs no `adb
connect` / `tcpip` and never moves to another device. It reads `adb devices`,
`getprop`, the [access policy](#access-policy) probes and the lease table;
concurrent waiters share those reads. The result carries `state`, `ready`,
`target`, `nextAction` (`code`, `hint`), `retry` (`after-delay`, `after-action`,
`never`), `retryAfterMs` (with `after-delay`), `timedOut` and `waitedMs`. Run a
device action only when `ready` is true; the action still checks the policy and
lease itself.

| `state` | Meaning | Keeps waiting |
|---|---|---|
| `ready` | usable now (`ownLease` tells whether this chat holds it) | no |
| `needs-verification` | after human Live control: take a screenshot first | no |
| `offline` | not connected (`aliasConnected`: the same phone is on USB/mDNS, a hint only) | yes |
| `tcpip-lost` | TCP ADB stopped listening on the last reconnect | no |
| `unauthorized` | the phone refuses this ADB host | yes |
| `booting` | emulator not booted yet | yes |
| `locked`, `in-human-use`, `use-unknown` | screen locked, a person uses it (also Live control), or use unknown | yes |
| `reserved` | another holder's lease (only `ownerType` and `expiresAt`) | yes |
| `consent-pending` | the access card is open | yes |
| `not-released` | personal device not handed over | no |
| `access-denied` | the user denied access or the card expired (last 10 minutes) | no |
| `not-accessible` | not a pool device of this project (no owner details) | no |
| `target-changed` | the address moved, or another phone answers at it | no |
| `emulator-uncertain` | instance replaced, closing, or assignment uncertain | no |
| `adb-unavailable`, `probe-failed`, `cancelled` | host or read problem, or cancelled | only `probe-failed` |

A `cancelled` result has `retry: after-action` and no `retryAfterMs`: call again
only when the wait is still wanted.

Limitations: `tcpip-lost` is only known after a reconnect attempt in this server
process (otherwise the device shows `offline`). A denial answered while another
call was waiting is remembered in memory only. An unmanaged emulator that
leaves `adb devices` and returns (or loses and regains `device`) within one call
is `emulator-uncertain`, while one that is only `offline` so far (still coming
up) keeps waiting; a replacement
between two calls cannot be detected. A phone without a stored hardware serial
(`androidFacts.serialno`) cannot be told apart from another one that takes over
its address. A client that drops an HTTP bridge request
may not abort it, so the wait then ends at its timeout.

### Reading the app under test (`android_read`, `android_find`)

A structured view instead of a screenshot or a raw `uiautomator dump`. Both are
GUI Use tools (`CRETLI_GUI_USE_ENABLED=1`, otherwise `feature-disabled` before
any device work), send no input and return the GUI v1 snapshot
(`lib/gui-use/contract.js`).

- `android_read { serial, package, mode, max_nodes, max_chars, timeout_ms }`:
  `mode: "text"` (default) adds an indented outline in `text`, `"wireframe"`
  adds `bounds` in screen pixels. `max_nodes` 1-1000 (default 200), `max_chars`
  100-50000 (default 8000; caps the labels and the outline).
- `android_find { serial, package, query, limit, timeout_ms }`: case-insensitive
  substring of a label or resource name, `limit` 1-50 (default 10). Each hit
  comes with its nearest clickable ancestor; `matches` lists the refs that hit.

`truncated` and `view.partial` mean the answer is incomplete (a limit was
reached, the tree is empty, or a WebView exposes no nodes). `timeout_ms`
(1000-30000, default 15000) bounds the whole call including dump retries;
cancelling the request aborts the running ADB process.

**Requirements, checked before the dump and again after it:**

1. The chat's own explicit lease (`android_lease` or `android_acquire`);
   otherwise `lease-required`, `lease-lost` or `device-busy`. A read neither
   takes nor renews a lease.
2. `package` equals the package bound to this chat, device and instance by
   `android_launch`, `android_deploy` or `android_preview` (not
   `android_prepare`). A server restart drops bindings (`access-denied`).
3. The [access policy](#access-policy), with the bound package as tested app. A
   read raises no consent card.
4. The focused window is an activity or dialog of that package, every node of
   the dump belongs to it, and no visible overlay window of another package
   exists. The launcher, a focused keyboard, permission and system dialogs,
   popup windows and unreadable window data give `unsupported-window` with no
   content and no refs.
5. No Live takeover, instance replacement or window change happened during the
   read (`stale-view`, `stale-generation`).

A read never clears `state-verification-required`: after human Live control a
screenshot is still needed before any change.

**Privacy.** Input fields (`EditText`, `AutoCompleteTextView` and subclasses)
and password nodes never give their text or content description; a field is
named by its hint, a visible caption or `id:<resource name>`. Copies of a typed
value elsewhere in the view are removed (exact match, or contained when the
value has 4 or more characters). This happens before refs are stored or the
result is built; raw XML is never written, logged or returned.

**Refs** are opaque, live in server memory, and each read or find of a window
replaces the earlier ones. A ref is used by the action tools below.

**Limitations.** A custom-drawn input that does not report an `EditText` class
and is not marked `password` is read as ordinary text. A reformatted or very
short echo of a value is not recognised. A field's content description is
dropped even when it was only a caption. An own `PopupWindow` (for example a
dropdown) is refused as `unsupported-window`. Overlay detection relies on
`dumpsys window`, so a device whose system keeps a visible overlay window is
always refused. Canvas and game screens return little or nothing: use
`android_screenshot`.

### Acting on a ref (`android_tap`, `android_fill`, `android_wait`, `android_scroll`)

Agent rules and tool choice: [GUI Use for agents](gui-use-agents.md).

GUI Use only. With the flag off `android_tap` takes coordinates exactly as
before and the other three answer `feature-disabled`.

- `android_tap { serial, ref, package, timeout_ms }`: taps the centre of the
  element as it is on screen now. `ref` and `x`/`y` cannot be combined;
  `{ serial, x, y }` keeps working. A ref tap invalidates the chat's refs of the
  device, so read again before the next action.
- `android_fill { serial, package, ref, text, timeout_ms }`: replaces the value
  of one input field. 1-512 printable ASCII characters (`%s` is typed as a
  space, as with `android_text`), never a password field. It focuses the field,
  deletes the current value and types; the field is read again between these
  steps. It types only when the field is proven empty: no text and no content
  description, or a text equal to the `hint` attribute of the dump. After a
  delete pass the field is observed up to three times; a second pass follows
  only when the value changed. Otherwise nothing is typed (`status: "unknown"`,
  `code: "action-unavailable"`). The result never contains the value.
- `android_wait { serial, package, query, role, state, timeout_ms }`: `state`
  `appear` (default) returns the matching elements with fresh refs like
  `android_find`; `disappear` succeeds only on a complete view without a match.
- `android_scroll { serial, package, query, role, direction, max_steps,
  timeout_ms }`: swipes the largest scrollable area (`down` reveals content
  below) until exactly one element matches and returns its ref and `scrolled`.
  At most `max_steps` (1-10, default 10) swipes; it stops earlier when a swipe
  changes nothing.

`timeout_ms` (1000-30000, default 15000) bounds the whole call with retries. The
stdio bridge cuts a request after 30 s, so keep it below that there.

**Checks before every input**, inside the device slot: the chat's explicit
lease (same allocation), instance generation, no human Live control since the
call began, `state-verification-required`, the package binding, the access
policy, the focused window and a fresh sanitized view. No consent card is
raised. After human Live control a fresh `android_screenshot` is still needed.

**A ref acts only when it names exactly one element**: same chat, device,
generation, package, window and rotation, same place, role, label, class and
resource name and, inside a list, the same row content (so a recycled row is
refused). Two elements that differ only in position are `ambiguous-element`,
whether they were both there at read time or a copy appeared later, anywhere on
the screen. A single element that moved in the hierarchy is
`element-not-found`: read again. An element under the shown keyboard is `unsupported-window`
(hide it with `android_key` 111 or 4). There is no fallback to earlier
coordinates.

**Results.** Success of a tap or fill is `{ schemaVersion, status: "dispatched" }`:
input was sent, the effect is not verified. With
`expect` the wait, `confirmed`/`unknown` and the reported changes are described
in [GUI Use effects](gui-use-effects.md), as are `remember`/`since` of
`android_read`. A refusal before any input is
`{ schemaVersion, ok: false, code, retry }`; lease, policy and ADB refusals are
mapped to `access-denied`, `target-busy`, `target-unavailable` or `timeout`
(`state-verification-required` keeps its own error). A failure after input may
have been sent is `status: "unknown"`: nothing is repeated, read the view first.

**Limitations.** A ref cannot see that another view covers part of an element
inside the same app window, or that the screen changed to a different one that
has an identical element at the same place. Keyboard position comes from
`dumpsys window`; when it cannot be read, ref taps are refused while a keyboard
is shown. Replacing a value uses the delete key: a field that resists it (some
multi-line or formatted inputs) is not typed into. A dump may omit
the `hint` attribute and report a placeholder as text; such an
empty field cannot be told from one that keeps its value, so `android_fill`
refuses it (use `android_tap` and `android_text` there). The same applies to an
input that keeps a content description while empty.
`android_scroll` chooses the container itself.

## Android fleet

The fleet is the set of devices from `adb devices -l` joined with the device
registry (`data/devices.json`, see [Devices](devices.md#registry)) on the adb
serial, which for registered phones is always `host:port`.

- External and manual emulators (`emulator-N`) are visible and allowed across
  workspaces; pool-managed AVDs are visible and allowed only to their bound
  project (persisted across lease releases and server restarts; uncertain
  assignments fail closed).
- Registered Android `adb-wifi` entries that are available in every project or list
  the caller's workspace among their projects are fleet members. An entry of another workspace counts as
  unregistered for this caller, also when it is selected by serial.
- Any other physical transport (USB, unregistered Wi-Fi, ADB mDNS serials such
  as `adb-<id>._adb-tls-connect._tcp`) is `unregistered` and is never driven by
  an agent or the runner. To add a phone, connect it as `host:port` (for example
  `adb tcpip 5555` over USB once, then `adb connect <ip>:5555`) and register
  that endpoint with `testPool: true`.

Projects of an entry: `workspace` holds the first project folder (`''` = every
project) and `sharedWith` the further ones (`lib/devices/scope.js`). The owner picks
them under **Projects** on the device tile in Settings → Devices → Android, or in the
chat card after connecting; the request is `PATCH /api/devices/android/fleet/:id`
with `projects: 'all' | string[]` and `expectedProjects`, the list the owner saw; when it is
no longer current, the server answers `projects-changed` and changes nothing. A consent card
is bound to the registry entry it was raised for (`device-changed` otherwise). Registering a phone over USB in another project
shares the existing entry when the connected phone itself reports the registered
hardware serial; a serial only named by the caller never widens an entry.

Registry profile fields: `formFactor` (`phone|tablet|auto`; `auto` is a tablet
at a smallest width of 600 dp or more), `testPool` (default `false`),
`personal` (default `true`) and refreshed `androidFacts`.

### Access policy

One policy (`lib/android/access-policy.js`) is used by every agent/runner entry
point: all `android_*` MCP tools, the test runner and the fleet REST. A physical
device is allowed if and only if it is registered for the workspace ∧
`testPool=true` ∧ [ (`personal=false` ∧ use = `free`) ∨ (human-release window
open ∧ use ∈ {`free`, `busy`}) ]. Errors: `device-not-in-pool` (403),
`device-not-released` (403), `device-in-human-use` (409, for `busy` outside a
window and for `unknown`), `device-locked` (409). Background-only operations
that do not interact with or read the screen (`android_lease`, `android_install`)
still enforce pool membership and personal/release checks, but do not require
the screen to be free or unlocked. The human's own live preview in the panel is
not subject to this policy; it only takes the device lease.

### Human-use classification

`classifyDeviceUse` runs fixed probes (`dumpsys power`, `dumpsys window policy`,
`dumpsys window windows`, `cmd package resolve-activity --brief -a
android.intent.action.MAIN -c android.intent.category.HOME`, plus `dumpsys trust`
when `dumpsys window policy` omits `secure=` as on Android 16/17 and the device
is asleep or showing keyguard) and returns:

- `free`: the screen is asleep/dozing without a secure keyguard, or the
  foreground (`mCurrentFocus`) is the default launcher or a package the caller
  is testing (for MCP: a package this chat launched on that device);
- `locked`: a secure keyguard is shown, or the device sleeps with a secure lock;
- `busy`: another app is in the foreground (for example a remote desktop app);
- `unknown`: empty or unparsable output, an error or timeout, or a system
  window (notification shade, permission or other system dialog).

Only `free` permits use outside a release window; `unknown` always blocks.

### Human-release window

A signed-in owner can hand a device to agents for 1–1440 minutes (or permanently)
and take it back at any time. Timed windows are process memory: a server restart
closes them. MCP tools and widgets cannot open a window directly. When an
`android_*` MCP tool hits `device-not-released` or `device-in-human-use` (`busy`
foreground app) in a chat with a connected UI client, the server raises an
`android_device_access` consent card in the chat stream (`once` = 15 min,
`session` = 60 min, `hours8` = 8 h, `hours24` = 24 h, `permanent` after a second
confirmation, or `deny`); answering it through the owner-only
`POST /api/devices/android/access-consents/:consentId` route (browser owner
session + CSRF) grants the selected access on approval and unblocks the waiting or
retried tool call. `device-locked`, `device-not-in-pool`, `unknown` use states,
and headless chats without UI clients never show a consent card.

### Registering a device known in another project

When an `android_*` MCP tool hits `device-not-in-pool` for a serial registered in
another project, and the chat has a connected UI client, the server raises an
`android_device_adopt` consent card (`approve` | `approve_all` | `deny`) instead of only
reporting the error. `approve` runs the same `fleet.adopt` as "Use in this project too" in
Settings → Devices → Android, through the owner-only
`POST /api/devices/android/adopt-consents/:consentId` route (browser owner session
+ CSRF); it adds the chat's project to the entry (`approve_all`: every project, also ones
added later), and the tool call then re-runs
the access policy, so a personal device still needs its separate access card.
Headless chats get the error with a pointer to the Devices panel.

### Leases and concurrency

A lease (`lib/android/device-lease.js`) gives one owner exclusive use of a
serial for a bounded TTL: `live:<id>` (panel control session, renewed by its
requests), `mcp:<chatId>`, `test-run:<runId>` and `pairing:<sessionId>` (held
across all active transports of the device during transport switching). A
different holder gets `device-busy` (409) with only the holder type. Leases are
in memory, released on stop/error and expire by TTL.

All device-changing ADB work (live input, MCP tools, runner) goes through the
shared scheduler `withDeviceSlot`: one changing operation per device and at
most eight ADB operations in total; read-only discovery and screenshots only
count toward the total, so several devices can be captured in parallel.

### Reconnect

"Connect known" runs `adb connect <address>:<port>` for the workspace's pool
members only. The host must pass the endpoint guard (loopback or private
address; public, link-local and metadata addresses are refused before adb runs)
and the resolved address is used, so register pool phones by IP address so the
adb serial matches the registry. Reconnect itself never pairs or handles codes
(use [Pairing](#pairing) to pair a device). When the port refuses the connection
(Wi-Fi ADB is lost after a phone restart) the device is marked `tcpip-lost`;
re-enable it over USB with `adb tcpip 5555` or pair it again.

### TCP ADB and VPN addresses

Every debugging connection of a registered phone (fleet refresh, **Connect
known**, facts refresh, rebind, registering over USB) keeps `adb tcpip` on and
records what is needed to reach it later (`lib/android/adb-link.js`):

- When the phone has no TCP ADB port set, the server runs `adb tcpip 5555`. The
  switch restarts adbd, so it is skipped while any lease is held on the phone.
- The TCP port and the phone's own LAN (`wlan*`, `eth*`) and VPN (`tun*`, `wg*`,
  `tailscale*`, ...) IPv4 addresses are stored with the registry entry
  (`adbTcpPort`, `adbEndpoints`). Addresses not visible right now are kept, so
  connect once with the VPN switched on to record its address.
- **Connect known** tries the registered address first and then the stored ones.
  The address that works becomes the registered one, but only after its
  hardware serial matches.
- CGNAT addresses (`100.64.0.0/10`, Tailscale) are accepted only when the phone
  reported them on a VPN interface.
- A USB phone that is not registered yet can be registered with one click.

**Settings → Devices → Android** shows per registered phone the TCP port and
the stored addresses (with the last successful connection), and offers
**Connect**, **Enable / Disable TCPIP**, **Forget** and adding a VPN address by
hand. The **Enable TCPIP automatically** checkbox (`autoTcpip`, default on) turns
the automatic switch off for one phone; disabling TCPIP also unchecks it.

**Keep the screen on** (`keepAwake`, default off, owner-only) holds the screen of a
connected, unlocked phone or tablet on. Every 8 seconds `lib/android/keep-awake.js`
sends KEYCODE_UNKNOWN, which counts as user activity (KEYCODE_WAKEUP does not
restart the timeout). It also works on battery, changes no Android setting, and
never wakes a screen that is off or shows the lock screen. The device helper has its own
choice that works without a connection ([Keep the screen on](android-device-helper.md#keep-the-screen-on)).

Chats use the MCP tool `android_connect { id? }` (test-pool devices only): it
connects with the same fallback and returns state, `via`, stored addresses and
the TCP port. Editing addresses and switching TCPIP stay owner-only.

Two entries of one phone (same hardware serial or the same `host:port`) get a
**Merge entries** offer; the older entry survives with its settings and all
addresses. Registering a known phone at a new address updates its entry instead.

Owner routes: `POST .../:id/merge` (`{ otherId }`), `POST /api/devices/android/fleet/:id/connect`,
`POST .../:id/tcpip` (`{ enabled }`), `POST .../:id/endpoints`
(`{ host, port? }`), `DELETE .../:id/endpoints/:host`.

`adb tcpip` exposes ADB without TLS on every network of the phone until it
reboots (ADB host key authorization still applies). After a reboot, connect over
USB or wireless debugging once to switch it on again.

### Pairing

Wireless Debugging pairing (`lib/android/pairing.js`) lets a signed-in browser
owner pair a phone or tablet over the local network, switch it to `adb tcpip
5555`, connect to `<ip>:5555`, and register or refresh it in `data/devices.json`
(new entries default to `personal: true`, `testPool: false`, `formFactor: auto`,
with `androidFacts` refreshed).

- **Routes** (all require authenticated browser owner session, explicit
  workspace scope and `Cache-Control: no-store`; POST/DELETE also require CSRF;
  widgets and MCP callers receive 403; no MCP tool exposes pairing; sessions
  from another workspace return 404):
  - `POST /api/devices/android/pairing` (`{ "mode": "code" | "qr" }`)
  - `GET /api/devices/android/pairing/:id`
  - `POST /api/devices/android/pairing/:id/pair` (`{ host, pairPort, code, connectPort? }`)
  - `POST /api/devices/android/pairing/:id/connect` (`{ connectPort }`, continuation from `paired-needs-connect-port` without re-pairing)
  - `DELETE /api/devices/android/pairing/:id` (cancels, zeroes secret, releases leases)
- **Limits & TTL**: at most 2 active sessions per workspace (third → 429) and 1
  per target address; 3-minute inactivity TTL renewed on state transitions
  (including `connect`), 10-minute hard ceiling.
- **Secret handling**: 6-digit pairing codes and 12-character QR passwords exist
  only as in-memory `Buffer`s and are written exclusively to `adb pair` stdin
  (never argv, logs, errors, GET responses, chat, or `data/`). Buffers are
  zeroed after every attempt, error, cancellation, or expiry. Pairing success is
  determined from `adb pair` stdout (`Successfully paired`) because `adb` may
  exit 0 on failure.
- **QR & mDNS**: QR SVGs (`WIFI:T:ADB;S:cretli-<8>;P:<12>;;`) are generated
  locally offline (`lib/android/qr.js`) and returned only in the
  session-creating response (`no-store`). Before generating a secret or QR, the
  server checks `adb mdns check` and WSL networking mode (`/proc/sys/kernel/osrelease`
  + `wslinfo --networking-mode`; missing `wslinfo` is treated as NAT). On WSL2
  NAT (where mDNS multicast does not reach the Linux guest — switch WSL to
  `networkingMode=mirrored` to enable QR) or when mDNS is unavailable, the
  session immediately ends in `failed(mdns-unavailable)` without generating a
  password or SVG. Otherwise it polls `adb mdns services` every 1 s for up to
  60 s (`qr-timeout` if not scanned). Every host/port (including mDNS endpoints)
  is checked by `endpoint-guard.js` (loopback/private only).
- **Transport protection & `tcpip 5555` security note**: before running `tcpip
  5555`, the service identifies all active transports of the same physical
  device via `adb -s <serial> shell getprop ro.serialno` (fallback
  `ro.boot.serialno`) and atomically acquires `pairing:<sessionId>` leases on
  the whole group (including `<ip>:5555` and mDNS aliases). Any foreign lease
  (live, MCP, test-run) or unreadable identity on a leased transport aborts with
  `failed(device-busy)` without running `tcpip` or `disconnect`. Note that `adb
  tcpip 5555` opens ADB over plain TCP (without TLS) on the local network until
  the phone reboots; ADB host RSA key authorization remains enforced. If `tcpip`
  fails (`tcpip-switch-failed`), the device remains paired over TLS and no
  port-5555 registry entry is written — you can finish switching manually with
  `adb connect <ip>:<connectPort> && adb -s <ip>:<connectPort> tcpip 5555`.
- **Existing registry entries**: if `<ip>:5555` already belongs to the same
  workspace (or is global), only `androidFacts` (and an empty `name`) are
  updated without duplicating the entry or changing `workspace`, `testPool` or
  `personal`. If it belongs to other projects only, the same entry is shared with this one.
- **Pairing UI** (`app_front/features/devices/androidPairingWizard.js`,
  `androidPairingState.js`): in Devices → Android → Android Lab, **Pair device**
  opens a `cr-dialog` with **Pairing code** (default) and **QR code** tabs.
  Code mode collects IP, pairing port, 6-digit code (`inputmode="numeric"`,
  `autocomplete="off"`), and an optional connection port, clearing the code from
  component state and the input immediately on submit, error, close, or mode
  switch (never written to `localStorage` or URLs). When pairing succeeds
  without a detected connection port (`paired-needs-connect-port`), the wizard
  shows only the connection port field and calls `POST .../connect` without
  re-entering the code. QR mode renders the local server `<svg>` without
  external requests, displays a validity countdown, and clears the SVG on
  close, expiry, failure, or scan progression; `mdns-unavailable` and
  `qr-timeout` show the WSL2 NAT / `networkingMode=mirrored` explanation with a
  **Use code** button instead of a QR code. Progress polls every 1 s, cancel
  calls `DELETE .../pairing/:id`, stale responses are dropped on workspace
  change, fleet tiles show a dedicated label for the `pairing` lease owner, and
  a newly paired device is highlighted as personal and outside the test pool
  with **Add to pool** and **Edit** actions.

### Fleet REST

All routes need the authenticated session and explicit workspace scope; POST and
PATCH also need CSRF and a signed-in browser owner session. Widget/MCP callers
are refused; responses are `no-store`.

- `GET /api/devices/android/fleet?workspaceFolder=...[&classify=1]`
- `DELETE /api/devices/android/fleet/:id` removes a registered entry (owner only,
  no body; `device-busy` while a lease is held; every refusal is JSON with `error`)
- `PATCH /api/devices/android/fleet/:id`, JSON with only `formFactor`,
  `testPool`, `personal`
- `POST /api/devices/android/fleet/:id/release`, JSON `{ "minutes": 30 }`
  (1–240) or `{ "revoke": true }`
- `POST /api/devices/android/fleet/:id/facts` refreshes `androidFacts`
- `POST /api/devices/android/fleet/reconnect`

### Migration from `androidMcpAllowPhysical`

The former server setting `androidMcpAllowPhysical` is removed and ignored:
setting it to `true` no longer exposes any physical device. Instead, add the
phone to the registry as an `adb-wifi` `host:port` entry with `testPool: true`
(and `personal: false` for a dedicated test phone, or open a human-release
window for a personal one).

Focused verification:

```sh
node --test tests/android-pool.test.js tests/android-emulator.test.js tests/android-fleet.test.js tests/android-device-lease.test.js tests/android-device-use.test.js tests/android-mcp-tools.test.js tests/android-live.test.js tests/android-routes.test.js tests/android-devices.test.js tests/devices-store.test.js tests/devices-routes.test.js
```

## Android test runs

Building an app once and testing it in parallel on the fleet (config
`.cretli/android-test.json`, consent per config hash, instrumentation / flow /
smoke suites, artifacts and the `android_test_*` MCP tools) is described in
[Android test runs](android-testing.md).

### Initializing an isolated AVD

An unknown AVD is not evidence of an empty profile. Starting or acquiring an AVD
without a persistent assignment fails with `avd-unassigned` (403), which only a
human can resolve. It is never bound on first use: Cretli cannot tell a
never-started AVD from one that already holds data (Android Studio, an earlier
installation, a lost registry), so agents stay fail-closed.

From a chat the agent only asks: `android_emu_start` and `android_acquire` raise an
`android_avd_assign` consent card (`approve` | `clean` | `deny`) and continue once
it is approved. The card lasts 24 hours and is created even when no Cretli UI is
open; a late answer resumes the chat. It is answered through the owner-only
`POST /api/devices/android/avd-consents/:consentId` (browser owner session +
CSRF), which uses the AVD and workspace recorded on the card. Pending cards are
kept in `data/android-avd-consents.json` and survive a server restart.

The owner can also approve it in **Settings → Devices → Android → Emulators without a
project**:

- **Assign to this project** binds the AVD, with its data, to the selected project.
- **Mark as clean** certifies that it holds no data; the project that starts it
  first gets it.

The buttons call `POST /api/devices/android/emulator/approve`
(`{ avd, mode: "project" | "clean" }`), which needs the owner browser session,
CSRF and a workspace scope. Widget, MCP, agent and browser-preview sessions are
refused, and no MCP tool can approve. It never changes an existing assignment
(`avd-already-assigned`, 409) and refuses a running AVD (`already-running`, 409).

`emulator-assignment-uncertain` is kept for state that cannot be proven (corrupt
registry, uncertain running instance); approval cannot override it. The client
`cleanProfile` flag does not certify cleanliness and never triggers an automatic
wipe.

## Pool and chat Live cards

Android shows scoped pool startup, readiness, module, lease owner type and expiry,
queue positions/timeouts, idle shutdown estimate, pin state and bounded emulator
logs. Pin protects against idle shutdown and does not acquire control. The idle
estimate is suppressed while a lease or pin protects the emulator.

`widget_show { type: "android", props: { serial: "emulator-5554" } }` creates a
reference card in chat. It resolves scope from the card's chat on every REST
request; props cannot select another project or turn on input. Screenshot,
refresh, observe, explicit control, touch gestures, navigation and fullscreen
(with a dialog fallback on phones) use the existing owner-only Android API.
Screenshots are memory-only object URLs. Hiding/removing a card, hiding the page,
or settling/expiring the widget aborts capture, stops Live and releases URLs.
A lost stream disables input immediately; reconnection observes only. A 410
expiry needs a new explicit action and does not automatically reacquire control.

Take control never preempts an MCP lease or an active test. It returns
`device-busy` until the owner finishes and releases; even a released/expired
lease cannot transfer while an operation is still executing. The human retries
explicitly after release. Access and instance generation are rechecked before
the new `live:<id>` session is confirmed. Queued MCP input rechecks ownership at
execution, so it cannot execute under human control. Human control invalidates
old screen assumptions: subsequent MCP mutations return
`state-verification-required` until that chat obtains a fresh
`android_screenshot` after human control ends. Reacquiring an explicit lease
alone does not bypass this check. The agent must inspect the screenshot and
replan rather than resume an old sequence. A screenshot taken during human
control or across a new takeover does not satisfy verification.

The chat-state verification gate also applies to MCP preview, scenario, deploy
and test-run operations, even when their device lease is named `test-run:*`.
Pool acquisition is followed by a fresh check and every guarded operation
checks again inside the device slot. Screenshot verification requires both a
capture started outside human control and an unchanged epoch after capture.
Runner cleanup ignores cancellation for best-effort restoration, but never
ignores ownership: a lost allocation or generation blocks all cleanup ADB calls.
The run records failed restoration rather than changing the new owner's device.
