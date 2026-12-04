# Android in Devices

Devices → Android shows authorized transports already connected to the Cretli
host's ADB server. Select the project folder with the existing workspace picker,
then select a device, refresh discovery or request a screenshot. USB, Wi-Fi and
ADB mDNS serials are supported. Offline and unauthorized devices are omitted.
Pair/connect the phone outside this panel; pairing codes are never accepted or
stored here. ADB device availability is host-wide, not a per-project registry.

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
The service permits two concurrent operations and checks PNG headers and bounded
dimensions (8192 per side, 16 million pixels). Errors expose stable codes, not
ADB stderr. Responses are `no-store`. Screenshots stay in memory, and object URLs
are released on refresh, device/project changes or component removal. The
client drops stale results, aborts old requests, and uses a 25 s request deadline.

## Panel scope and next stage

This is discovery and an on-demand still preview. Project choice uses the
existing workspace picker. The live server API below is available for the next panel stage. The current
panel has no streaming, touch/keyboard control, automatic build/deploy or dedicated Android build/run/logcat action in this
panel. Existing Tasks remain usable independently. In a project such as my-app,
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
CRETLI_ANDROID_UI_BUNDLE="$bundle" CRETLI_ANDROID_LIVE=1 node --test tests/android-ui.test.js
```

The build writes only to a fresh OS temporary directory. UI tests create an
isolated local Express server and auth store plus a test Chromium instance; they
never start/restart production Cretli. The normal UI run uses two fake devices to
exercise selection. The explicit live run requires an already authorized ADB
phone and reads one real screenshot; it does not install, start, stop, erase or
uninstall apps. Captures are decoded in the browser without saving a phone PNG.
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
rendering. At most two instances may be starting or running at once. Emulator
output is retained in a bounded in-memory tail while the process is known to
this server. Stop uses `adb emu kill`, with SIGTERM fallback only for the PID
spawned by this service. A Cretli systemd service restart can terminate child
processes, including an emulator started by Cretli; start the emulator again
after restarting the service.

- `GET /api/devices/android/emulator/status?workspaceFolder=...`
- `POST /api/devices/android/emulator/start?workspaceFolder=...`, JSON `{ "avd": "Pixel_9" }`
- `POST /api/devices/android/emulator/stop?workspaceFolder=...`, JSON `{ "serial": "emulator-5554" }`

All routes require an authenticated owner session and explicit workspace scope;
POST requests require CSRF. Widget and MCP callers are rejected. Responses use
`Cache-Control: no-store`.

## Live preview and control API

The live API supports every currently authorized ADB transport, including USB
phones and emulators. All endpoints are POSTs under
`/api/devices/android/live/`, with explicit workspace scope, a real signed-in
browser owner session and session CSRF. Widget/MCP callers are rejected. Session
ids are random secrets carried in JSON bodies, never in URLs. Every live response
uses `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.

- `start`: `{ "serial": "usb123", "quality": "medium" }` returns
  `{ "ok": true, "id": "...", "serial": "usb123", "quality": "medium", "expiresInMs": 1800000 }`.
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
- `stop`: `{ "id": "..." }` releases the session and aborts active ADB commands.

Only one session may reserve a device, including while its start is pending.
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

Focused server verification:

```sh
node --test tests/android-live.test.js tests/android-routes.test.js tests/android-devices.test.js
npm run lint
npm run typecheck
```

Tests use bounded fake ADB transports plus real sharp JPEG encoding. They do
not replace the parent acceptance smoke on a prepared AVD: start, boot, frames,
tap/swipe/text, disconnect and stop. That smoke requires an available SDK/AVD
and KVM access on Linux.
# Publishing APK builds

For private LAN or VPN installation links, see [APK publishing](apk-publishing.md).
