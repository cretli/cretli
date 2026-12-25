# Android test runs

A test run builds an Android project **once**, then installs and tests it **in
parallel** on every selected device that the [fleet access
policy](android-devices.md#access-policy) allows, collects artifacts and returns a
result per device. An agent can do this through MCP without a human, except for
the build consent.

Code: `lib/android/test-runner.js` (orchestration), `test-config.js` (config,
APK checks, aapt2 metadata), `test-flow.js` (built-in flow steps),
`instrumentation-parser.js`, `test-history.js` (records, artifacts, retention),
`test-consent.js` (consent registry).

## Config: `.cretli/android-test.json`

The file lives in the project workspace. It is read once per start (no
symlink, inside the workspace realpath, at most 256 KiB); its SHA-256 is part
of the consent key.

```json
{
  "build": { "commands": [["./gradlew", "--console=plain", ":app:assembleDebug", ":app:assembleDebugAndroidTest"]], "timeoutMs": 900000 },
  "apks": { "app": "app/build/outputs/apk/debug/app-debug.apk", "test": "app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk", "package": "com.example.app" },
  "permissions": ["android.permission.POST_NOTIFICATIONS"],
  "clearData": false,
  "disableAnimations": true,
  "demoMode": false,
  "record": false,
  "keepAwake": true,
  "postInstall": { "restoreAccessibility": ["com.example.app/.CaptureAccessibilityService"] },
  "suites": {
    "unit": { "type": "instrumentation", "shard": true },
    "onboarding": { "type": "flow", "steps": [
      { "action": "launch" },
      { "action": "waitFor", "text": "Welcome", "timeoutMs": 10000 },
      { "action": "tap", "text": "Continue" },
      { "action": "systemDialog", "anyText": ["Allow", "Zezwól"], "optional": true },
      { "action": "screenshot", "name": "home" }
    ] },
    "smoke": { "type": "smoke", "monkeyEvents": 300, "seed": 42 }
  }
}
```

- `build`: argv lists (or `{ commands, timeoutMs }`), run sequentially with
  `cwd` = workspace and no shell. Default timeout 15 min, maximum 60 min. The
  last 64 KiB of output are kept in the run record.
- `apks.app` (required) and `apks.test`: workspace-relative `.apk` files. The
  realpath must stay inside the workspace (a symlink pointing outside is
  rejected with `apk-outside-workspace`), at most 300 MB. `apks.package`, when
  set, must equal the package from `aapt2 dump badging` (`apk-package-mismatch`).
- Package, version, `minSdk`, the launchable activity and native ABIs come from
  `aapt2 dump badging`. `aapt2` is resolved from the SDK build-tools with the
  same code as APK publishing (`resolveAapt2` in `lib/apk/service.js`);
  `apksigner` is not needed. No build-tools → run `failed` with
  `apk-tools-missing`.
- Opt-in options: `permissions` (`pm grant` per name, or `"all"` for
  `install -g`), `clearData` (`pm clear`), `disableAnimations` (the three global
  animation scales set to 0), `demoMode`, `record` (video, `recordSeconds` ≤
  180).
- `keepAwake` is **on by default** (opt out with `false`): see
  [Screen and lock](#screen-and-lock).
- `postInstall.restoreAccessibility`: accessibility services of the app that
  must survive the reinstall (see [Accessibility](#accessibility)).

### Suites

- `instrumentation`: `am instrument -w -r` per device with the `runner`
  component (default `<test package>/androidx.test.runner.AndroidJUnitRunner`,
  so `apks.test` is required without `runner`), optional `args`
  (`-e key value`, validated tokens) and `shard: true` (or the start option
  `shard`) → `-e numShards N -e shardIndex i` over the N devices that run. The
  raw output is parsed into JUnit-style JSON: status codes `1` start, `0` pass,
  `-1` error, `-2` failure, `-3` ignored, `-4` assumption failure; a started
  test without a final code, `shortMsg=Process crashed.` or
  `INSTRUMENTATION_FAILED` mean the test process crashed (`crash`).
- `flow`: built-in JSON scenario, steps run in order and stop at the first
  failure:
  `launch`, `tap {text|id|desc}` (centre of the node bounds from
  `uiautomator dump`) or `tap {x, y}` with `x, y ∈ [0,1]` mapped onto the
  current screen (works on phones and tablets in any orientation), `swipe
  {x1,y1,x2,y2, durationMs}`, `type {text}` (printable ASCII), `key {code}`
  (same whitelist as live control), `waitFor {text|id|focus, timeoutMs}` (the
  default way to wait), `assertVisible`, `screenshot {name}`, `systemDialog
  {anyText: [...], verify?, optional?}` (clicks the first text of the list that
  is on screen, e.g. MediaProjection or notification prompts; `verify:
  { dumpsys: "media_projection" | "notification", contains? }`), `orientation
  {value: portrait|landscape|reverse-portrait|reverse-landscape}` (restored at
  the end), `back`, `sleep {ms}` (only when written explicitly, ≤ 30 s) and
  `manual {reason}`. A `manual` step yields `skipped-manual` for the device and
  never counts as passed. `uiautomator dump` is retried on "could not get idle
  state".
- `smoke`: launch, wait for the app activity in focus, screenshot,
  `monkey -p <pkg> -s <seed> --throttle <ms> <events>`, crash/ANR check.

## Emulators in test runs

Runs use the same emulator registry and pool as the panel and the MCP tools
(`lib/android/emulator.js`, `lib/android/pool.js`, see
[Android devices](android-devices.md#emulator)). The `pool` selection keeps
this project's managed emulators, external/manual emulators, and workspace
test-pool phones, while excluding foreign-project managed AVDs and uncertain
assignments before reading device properties, screenshots, or logs (including
when requested explicitly by serial), without exposing owner details. A run
only drives an emulator and never stops or restarts one. A just-started
emulator is usable once the emulator status shows `ready` (boot completed and
the package manager answering), not at the boot flag alone. Emulator start/stop
and pool allocation share the same slot and device-lease rules as other
mutations, so a run's `test-run:<runId>` lease makes a stop or conflicting
acquire wait/refuse (`device-busy`), active run operations extend the
emulator's activity timestamp, and releasing the run's lease updates idle
tracking and wakes queued pool waiters.

## Run lifecycle

1. **Consent** (see below).
2. **Build once**, sequentially. A failing command (exit code, timeout,
   missing binary) ends the run as `build-failed`; no device is touched.
3. **Device selection**: `devices` is `"pool"` (every connected emulator and
   test-pool member of the workspace) or a list of registry ids / adb serials.
   Each device passes the access policy and takes the lease
   `test-run:<runId>` (10 min TTL, renewed by every device call and by a
   heartbeat; a lease that expires or is taken over stops that device with
   `lease-lost`, settings are still restored). An id and the serial of the same
   device are one session. Rejected devices get `status: "rejected"` with a reason
   (`device-not-in-pool`, `device-not-released`, `device-in-human-use`,
   `device-locked`, `device-busy`, `tcpip-lost`, `device-offline`,
   `device-not-found`, `abi-mismatch` when the APK has native libraries for
   none of the device ABIs, `sdk-below-min-sdk`); the others continue. The
   warning `min-sdk-not-covered` is added when no running device has SDK ==
   the app `minSdk`.
4. **Per device, in parallel** (one promise per serial; every ADB call goes
   through the shared slot scheduler, max 8 ADB operations host-wide): wake
   (`KEYCODE_WAKEUP`) and policy re-check, settings snapshot, `install -r`
   (app, then test APK), preparation, suite, logcat and crash analysis,
   artifacts, restore, lease release (also on error and cancel).
5. **Launch** uses `am start -W -f 0x10008000 -n <pkg>/<activity>` with the
   badging activity.
6. **Logcat**: the device time (`date +%s`) is taken at the start;
   `logcat -d -b main -b system -b crash -T <time>` without a PID filter (ANRs
   are logged by system_server), limited to 2 MiB, the buffer is never
   cleared. A crash is `FATAL EXCEPTION` followed by `Process: <pkg>` (also
   `<pkg>:<process>`), or a native tombstone `>>> <pkg> <<<`; an ANR is `ANR in
   <pkg>`. A crash or ANR turns the device result into `crash`.
7. **Video** (`record: true`): `screenrecord --time-limit ≤ 180`, stopped with
   SIGINT so the MP4 is finalized, then pulled. Without `screenrecord` the step
   is `skipped` with `screenrecord-missing`.
8. **Cancel** (`android_test_stop` / REST cancel) aborts the running ADB and
   build processes; restores and lease releases still run.

Run statuses: `awaiting-consent`, `building`, `running`, `completed`,
`build-failed`, `failed` (with `error`, e.g. `apk-tools-missing`),
`consent-denied`, `consent-timeout`, `cancelled`, `interrupted` (the server
stopped during the run). Device statuses: `passed`, `failed`, `crash`,
`skipped-manual`, `error` (with `reason`, e.g. `lease-lost`), `rejected` (with
`reason`), `interrupted` (with `reason` `device-locked` or
`device-in-human-use`, see [Screen and lock](#screen-and-lock)),
`cancelled`. A suite runs under its `timeoutMs` (default 30 min, also for
flows and smoke). It is a hard deadline: a running device call or wait is
aborted, a queued call that only gets its slot after the deadline never runs,
and a flow `sleep` never waits longer than the remaining time. Past it the
device ends `failed` with `suite-timeout` (or `interrupted`, see below). Smoke
passes only when every step (activity in focus, screenshot, monkey) passed.

### Restored settings

Saved before and restored in `finally` (also after a failing step and after
cancel): `enabled_accessibility_services`, the animation scales,
`sysui_demo_allowed` (+ demo `exit` broadcast), `accelerometer_rotation` /
`user_rotation` (only when a flow changed orientation) and
`stay_on_while_plugged_in`. Demo mode is best effort: One UI may ignore parts
of `com.android.systemui.demo`, which is noted as `demo-mode-best-effort`.

### Accessibility

Reinstalling an app disables its accessibility services. Before the install
the runner reads `settings get secure enabled_accessibility_services`; after
the test it writes back exactly that value (like `scripts/android-dev.sh run`
in Crejt Shot) and checks `dumpsys accessibility` for "Crashed services". The
step `a11y-restore` records `restored`, `crashed` and `notEnabledBefore`. A
service that was not enabled before the test is never enabled.

### Screen and lock

`keepAwake` (default on) saves `stay_on_while_plugged_in`, runs `svc power
stayon true` for the run and restores the value afterwards. It only works while
the device is powered: keep test devices on a charger. A device with a PIN must
be unlocked when the run starts; a device on battery may still sleep and lock
during a long suite. When the suite fails, errors or times out, the runner re-checks
the device (a separate, bounded check): a shown keyguard ends the device as `interrupted` / `device-locked`, and
another app in front as `interrupted` / `device-in-human-use`, not as a test
failure (the original result is kept in `notes` as `suite-result:<status>`). A
system window (`unknown`) keeps the test result, since it is often the app's own
dialog. A user cancel (`cancelled`) and a lost lease (`lease-lost`) keep their
own result without a re-check.

## Consent

The build executes project code as the host user (same trust model as
[measurement scripts](devices.md#security-trust-model)). A human approves the
pair `[workspace, SHA-256 of the config bytes]`. Grants are process memory: after
a server restart consent is required again, and any byte change of the config
needs a new consent.

- **MCP**: with a grant, `android_test_run` returns `runId` at once. Without
  one it creates the run in `awaiting-consent`, shows a consent card in the
  chat (kind `android_test_run`: workspace, config path and hash, build
  commands, devices) and waits up to 25 s. If the human answered in time it
  returns the started `runId`; otherwise `consent-pending` with `runId` and the
  card id. A later approval starts the run by itself; deny → `consent-denied`,
  no answer within 120 s → `consent-timeout`. The card is answered through
  `POST /api/devices/android/test-consents/:consentId` with `{ chatId,
  decision: "once"|"deny" }` (owner session + CSRF).
- **REST/UI**: `POST /api/devices/android/test-runs` without a grant answers
  `409 consent-required` with the same presentation; the UI shows it and repeats
  the request with `consent: { hash }`, which only an owner browser session with
  CSRF may send. Widget, MCP and integration callers can never pass `consent`
  (MCP refuses the argument with `consent-not-allowed`).

## MCP tools

- `android_test_run { suite, devices?: ["pool"] | [id|serial, ...], shard? }`
  (mutating; blocked in Plan/read-only mode).
- `android_test_runs { runId? }`: list, or details per device: status and
  reason, test summary and failing tests, flow steps, crashes/ANRs, logcat
  excerpt, absolute screenshot and artifact paths, warnings.
- `android_test_stop { runId }`: cancel.

## REST

All routes need the authenticated session, answer `no-store` and refuse
widget/MCP callers. Start, cancel and consent answers also need CSRF and an owner
browser session. Every route except the consent answer also needs the workspace
scope (`workspaceFolder`). The consent answer is the exception on purpose: the
prompt is bound to its chat (the registry refuses another `chatId` with
`forbidden-chat`), and the workspace and config hash that get granted come from
the stored prompt, never from the request.

- `GET /api/devices/android/test-suites?workspaceFolder=...` → `{ configPath, suites: [{ name, type }] }` (suite picker of the UI; reads the config, never builds; `test-config-missing` 404 without a config)
- `POST /api/devices/android/test-runs?workspaceFolder=...` `{ suite, devices?, shard?, consent?: { hash } }` → 202 `{ run }` or 409 `consent-required`
- `GET /api/devices/android/test-runs?workspaceFolder=...`
- `GET /api/devices/android/test-runs/:runId?workspaceFolder=...`
- `POST /api/devices/android/test-runs/:runId/cancel?workspaceFolder=...`
- `GET /api/devices/android/test-runs/:runId/artifacts/:deviceKey/<name>?workspaceFolder=...` where `<name>` is `result.json`, `logcat.txt`, `logcat-package.txt`, `instrumentation.txt`, `video.mp4` or `screenshots/<name>.png`
- `POST /api/devices/android/test-consents/:consentId` `{ chatId, decision }`

## UI: Devices → Android → Android Lab

The Android tab shows the Lab section (`app_front/features/devices/androidLabPanel.js`,
view model `androidLabModel.js` / `androidLabState.js`, REST client
`app_front/core/api/androidLab.js`) above the emulator and live preview.

- **Fleet grid**: one tile per fleet row (name, model, phone/tablet/emulator,
  Android version and API, battery, online / offline / `tcpip-lost` /
  unregistered, test pool, personal, use classification, lease holder). Tiles
  wrap; on a phone they form one column. Registered devices edit `formFactor`,
  `testPool` and `personal` in place (the registry form in Devices keeps its
  `adb-wifi|chrome-cdp` kinds). "Connect known" calls `fleet/reconnect`.
  Personal devices offer "Release to agents for N min" (15/30/60/120) and
  "Take back"; the countdown runs locally and the tile falls back to "not
  released" when it ends. A thumbnail is one capture on request (the existing
  screenshot route), never a stream.
- **Test run**: suite picker from `test-suites`, devices multi-select (default:
  connected pool devices the policy allows now; personal ones only while
  released), "Run tests". A `409 consent-required` opens a `cr-dialog` with the
  workspace, config path, SHA-256 and build commands; "Allow and run" repeats the
  same request with `consent: { hash }`. The run is polled while active
  (progress `done/total`, where `pending` and `running` devices are not finished;
  cancel). Polling stops with a message when the run is gone or the session is
  lost (401/403/404) or after five failed polls in a row.
- **Watching**: "Watch live" on a tile opens the existing live preview in
  `observe` mode (frames only, the control toggle and navigation stay hidden),
  so the user sees what an agent or test does on the phone.
- **Result matrix**: rows = devices, columns = flow steps, instrumentation tests
  or runner steps, plus screenshots no step references. Status colours come from
  `--cr-*` tokens; `skipped-manual` has its own (dashed) style and `rejected`
  rows show the skip reason (`device-in-human-use`, `device-locked`,
  `device-not-released`, `tcpip-lost`, `abi-mismatch`, …). The warning
  `min-sdk-not-covered` is shown above the matrix. Clicking a screenshot opens a
  full preview that switches between devices for the same step. Crash/ANR rows
  show the logcat excerpt. "Retry failed devices" repeats the suite only on
  devices with `failed`, `crash`, `error` or `interrupted` (never on `rejected`
  or `skipped-manual`). The matrix scrolls horizontally inside its box on narrow
  screens.
- **History**: the last runs of the workspace; open one, or pick two to compare
  the status per device.
- A workspace switch drops every late response of the previous workspace
  (generation counter in `AndroidLabState`).

UI verification (fake fleet/runner, isolated server, headless Chromium):

```sh
node --test tests/android-lab-model.test.js tests/android-lab-state.test.js tests/android-lab-routes.test.js
bundle=$(node scripts/build-android-panel-test.mjs)
CRETLI_ANDROID_UI_BUNDLE="$bundle" node --test tests/android-lab-ui.test.js tests/android-ui.test.js
```

## Artifacts and retention

`data/android-test-runs/index.json` holds the run records;
`data/android-test-runs/<runId>/<deviceKey>/` holds `result.json` (including
`versionName`/`versionCode` from `dumpsys package`), `logcat.txt`,
`logcat-package.txt`, `instrumentation.txt`, `screenshots/*.png` and optionally
`video.mp4`. At most 50 runs and 1 GiB are kept; the oldest finished runs are
removed together with their files (registry entry `store.androidTestRuns`).

## Verification

Automated (fake ADB and fake build):

```sh
node --test tests/android-test-runner.test.js tests/android-test-consent.test.js tests/android-test-units.test.js
```

**Manual smoke after integration** (real devices, not part of CI):

1. Register two or three phones/tablets as `adb-wifi` `host:port` entries with
   `testPool: true` (`personal: false` for dedicated test devices), plug them
   into chargers, unlock devices with a PIN.
2. Add `.cretli/android-test.json` to an app project and call
   `android_test_run { suite: "smoke" }` from a chat; approve the card.
3. Check with `android_test_runs { runId }`: one build, a result per device,
   screenshots readable, logcat excerpt present.
4. Repeat with a flow that taps by text and by relative coordinates on a phone
   and a tablet, and with an instrumentation suite with `shard: true`.
5. Verify afterwards on each device: accessibility services, animation scales,
   orientation, demo mode and the "stay awake" developer option are back to
   their previous values; cancel a long run and verify the same.
## Profile modułu

Plik projektu `.cretli/android-test.json` może zawierać `profiles`. Kompletny
[przykład konfiguracji](examples/android-test.json) należy skopiować do projektu
aplikacji i dostosować ścieżki, pakiet oraz zadania Gradle.

| Pole profilu | Znaczenie |
| --- | --- |
| `variant` | Wariant Gradle; domyślnie wybiera `:app:assemble<Wariant>` |
| `task` | Jawne zadanie modułu, np. `:mobile:assembleDebug`; ma pierwszeństwo przed `variant` |
| `apk` | Ścieżka APK względem workspace; wyjście poza workspace jest zabronione |
| `package`, `activity` | Oczekiwany pakiet oraz aktywność startowa; aktywność może zaczynać się kropką |
| `api`, `abi` | Minimalne API urządzenia i wymagana architektura; wartości są ciągami znaków |
| `language`, `theme` | Język aplikacji i motyw `light`, `dark` lub `system` |

`android_prepare { profile }` sprawdza JDK (`javac` i `java`), uruchamia ADB,
sprawdza platformę SDK, dostęp do KVM i akcelerację, konfigurację AVD wraz
z obrazem systemu, wolne miejsce (minimum 2 GiB) oraz metadane istniejącego APK.
Przy podanym API/ABI potrzebny jest odpowiadający mu AVD i platforma SDK.
Nieznane fakty API/ABI blokują instalację zamiast zgadywania zgodności.
Brak zbudowanego APK jest dopuszczalny w prepare (`apk: null`).

`android_deploy { profile, devices }` używa tego samego config/consent/runner.
Zgoda na build pokazuje faktycznie wybrane zadania. Cache buildu uwzględnia
konfigurację, profil, polecenia, gałąź, HEAD oraz treść i tryb plików tracked
oraz untracked. Skrót APK musi zgadzać się z manifestem cache. Zmiana źródeł,
gałęzi, wariantu, konfiguracji lub APK wymusza build. Brak repozytorium,
symlinki wejściowe, przekroczenie limitów (20 tys. plików / 128 MiB), błędy Git
oraz dodatkowe ignorowane wejścia oznaczają niepewność i wymuszają przebudowę.
W szczególności projekty z ignorowanymi lokalnymi wejściami/wyjściami Gradle
mogą budować się przy każdym deploy. Cache nie zastępuje sprawdzenia źródeł.

Przed instalacją wymagana jest osobna zgoda dla workspace i SHA-256 APK;
zmiana APK wymaga nowej zgody. Ponieważ numer wersji oraz serial nie dowodzą
identyczności zainstalowanego APK, deploy zachowawczo wykonuje pojedyncze
`adb install -r`, również po reuse buildu. Tuż przed instalacją ponownie
sprawdza skrót pliku, lease, generację emulatora i izolację projektu.
Odmowa lub timeout nie powodują instalacji; utrata lease blokuje dalsze
wywołania ADB, w tym przywracanie ustawień. Deploy nigdy nie wywołuje
uninstall, clear ani wipe. Konflikt podpisu zwraca `signature-conflict`,
`stage: install` i `dataPreserved: true`.

Profil jest obsługiwany także przez `android_test_run`. Język aplikacji używa
`cmd locale get-app-locales/set-app-locales` (wymaga obsługi na urządzeniu,
zwykle API 33+). Motyw używa `cmd uimode night`. Nieznany stan ustawień
blokuje ich zmianę; poprzednie wartości są przywracane po zakończeniu.

`android_diagnose { profile, devices, package }` zwraca błędy środowiska
z `stage: precheck` i wynikami poszczególnych kontroli. Przy poprawnym
środowisku zwraca ograniczony logcat: dla wskazanego pakietu albo wybrane
zdarzenia systemowe. Błędy urządzenia zawierają etap operacji.

## Podgląd na żądanie i scenariusze (`android_preview`, `android_scenario`)

Oba narzędzia składają się z istniejących elementów: wspólnego poolu emulatorów
i leasingu `mcp:<chatId>` (bez drugiego locka), konfiguracji
`.cretli/android-test.json`, zgody na instalację, silnika flow oraz zrzutu
ekranu. Nie budują projektu — APK musi już istnieć (`android_deploy` lub
`android_test_run`); brak pliku to `apk-not-built` na etapie `verify-build`.

`android_preview { profile?, devices?, mode?, screen?, avd?, cleanProfile?,
expectSha256?, expectVersionCode?, seed? }`, `android_scenario { scenario, ... }`
(`scenario` to nazwa suity typu `flow`). Etapy: `config`, `verify-build`,
`device`, `wake`, `prepare`, `install`, `clear-data` (tylko clean/demo),
`launch`, `wait-screen`, `seed`/`scenario`, `verify-capture`, `screenshot`.
Wynik zawiera `image` (ścieżka PNG, wymiary), `device` (serial, AVD, API,
generacja, `reused`/`started`), `app` (pakiet, `versionName`, `versionCode`),
`build` (SHA-256 APK, czas budowy, zgodność z cache buildu), `install`,
`launch`, `stages` oraz `timingsMs`. Błąd zawiera `error` i `stage` kroku, który
zawiódł (dla scenariusza także `failedStep`).

Weryfikacja przed zrzutem: pakiet i `minSdk`/ABI APK, opcjonalne
`expectSha256`/`expectVersionCode` (`build-mismatch`), fakty urządzenia,
ponowna klasyfikacja użycia przez człowieka, okno na pierwszym planie należy do
aplikacji, SHA-256 pliku APK nie zmienił się w trakcie (`apk-changed-during-preview`)
i bajty zainstalowane na urządzeniu odpowiadają zweryfikowanemu APK.

Ponowne użycie oparte jest na dowodzie, nie na zgadywaniu: instalacja jest
pomijana tylko wtedy, gdy `pm path` zwraca dokładnie jeden `base.apk`, a jego
`sha256sum` na urządzeniu równa się SHA-256 zweryfikowanego pliku hosta. Serial,
generacja emulatora i `versionCode` nie są dowodem. Split APK, brak
`sha256sum`, inne bajty lub brak pakietu dają jedno `adb install -r`
(z zachowaniem danych) po zgodzie `install:<sha256>` — tej samej co w
`android_deploy`. Zmiana pliku APK podczas żądania (po `await`) unieważnia
decyzję o reuse. Emulator z poolu jest używany ponownie (`started: false`);
drugie żądanie o ten sam build i ekran nie startuje emulatora, nie instaluje
i — gdy ekran jest już widoczny — nie uruchamia aplikacji ponownie.

Tryby (`mode`):

| Tryb | Skutek |
| --- | --- |
| `continue` (domyślny) | Zachowuje dane aplikacji; nie restartuje aplikacji, gdy wskazany ekran jest już widoczny |
| `clean` | `force-stop` i `pm clear` przed startem |
| `demo` | `clean` + pasek demo systemu (12:00, bateria 100%, bez powiadomień); `seed` wskazuje suitę `flow`, która wpisuje wyłącznie fikcyjne dane |

`clean` i `demo` kasują dane aplikacji, więc działają bez karty tylko na
izolowanym, czystym profilu emulatora zarządzanego przez pool (`cleanProfile`).
W każdym innym przypadku (urządzenie fizyczne, profil projektu) pojawia się
osobna karta zgody na utratę danych, **za każdym razem nowa** — wcześniejsza
zgoda nie obejmuje kolejnego czyszczenia. Agent nie może jej udzielić: pola
`consent`, `confirmDataLoss` i podobne są odrzucane (`consent-not-allowed`).
Uruchomienie flow (`scenario`/`seed`) wymaga tej samej zgody na konfigurację co
`android_test_run` (SHA-256 pliku).

Selektor ekranu `screen` to dokładnie jedno z `text`, `id`, `focus` oraz
`timeoutMs` (domyślnie 15 s, maks. 120 s); timeout kończy się błędem
`wait-timeout` na etapie `wait-screen`.

Sprzątanie jest zawsze wykonywane: ustawienia (animacje, stay-on, tryb demo,
obrót) są przywracane, a rezerwacja zwalniana wyłącznie, gdy preview sam ją
zajął — lease wzięty wcześniej przez czat (`android_lease`/`android_acquire`)
pozostaje. Równoległe preview tego samego czatu na jednym serialu dzielą
rezerwację, jeden snapshot ustawień (przywraca je i zwalnia rezerwację ostatnie
z nich) oraz kolejkę transakcji instalacji: odczyt tożsamości APK, zgoda i
`adb install` są jedną jednostką na serial, więc dwa żądania dają jedną kartę
i najwyżej jedną instalację. Oczekiwanie na kartę zgody (install, clear-data,
konfiguracja) i w kolejce reaguje na anulowanie natychmiast; późniejsze „once”
niczego nie wznawia. Utrata lease lub zmiana generacji
emulatora blokuje dalsze wywołania ADB (także przywracanie), a lease innego
właściciela (`test-run:*`, `live:*`) kończy żądanie `device-busy` bez jego
naruszenia. Anulowanie sygnałem przerywa żądanie (`preview-cancelled`).

Regresje preview/scenariusza:

```sh
node --test tests/android-preview.test.js
```

Regresje konfiguracji, zgód, reuse, instalacji, diagnostyki i lease:

```sh
node --test tests/android-deploy.test.js tests/android-test-runner.test.js tests/android-test-consent.test.js tests/android-test-units.test.js tests/android-mcp-tools.test.js tests/android-device-lease.test.js tests/android-pool.test.js
```

## Visual comparisons and configuration profiles

See [Android visual comparisons](android-visual-comparison.md) for `android_compare`,
the authenticated REST comparison route, before/after/diff history, masks and retention.
Android Lab exposes configuration profiles; `fontScale` and `orientation` extend the
existing `language`, `theme`, `api` and `abi` profile keys. Cancellation and timeout
restore raw settings only while the same lease/allocation is still held; absent
settings rows are deleted rather than replaced with guessed values. Ownership loss
forbids cleanup ADB. Requested orientation is based on natural display dimensions
and must be observed before the profile counts as applied.

Flow steps `assertBounds` and `assertAccessible` are narrow assertions. UIAutomator
may already clip node bounds to the visible viewport, so `assertBounds` cannot
prove that content is not clipped. It only compares reported bounds with an explicit
viewport. `assertAccessible` checks text/content-description on the selected node;
it does not certify contrast, descendant labels, TalkBack order or complete accessibility.

## Host performance, separate queues and safe cancellation

Gradle builds in `deploy` and `test-runner` execute inside the dedicated bounded Gradle
queue (`lib/android/gradle-queue.js`, `androidPool.maxGradleBuilds`, default `1`), separate
from the AVD pool queue and the ADB device-slot scheduler. On POSIX, `runBuildCommand`
spawns each build command in its own process group (`detached: true`) and verifies PID
`startTicks` before terminating `-pid` on cancel or timeout so wrapper scripts leave zero
orphaned child processes. Cancelling a queued or starting AVD allocation removes only that
caller's entry and stops only an owned booting emulator generation (verified by `stillOwned`).

Regressions for host performance, queues, memory pressure, snapshots, low disk space and
cancellation:

```sh
node --test tests/android-host-performance.test.js
```

Real host benchmark measurements (1/2/3 emulator variants, 3-trial medians or documented skip
reasons): [Android Host Benchmark & Pool Diagnostics Report](android-host-benchmark-report.md).

## Managed APK flow (GUI Use)

Active only with `CRETLI_GUI_USE_ENABLED=1`; with the flag off every tool behaves
as before.

**Preflight** proves the APK before a device is reserved: the path after following
links stays inside the project or module, the application id, the SHA-256 and the
profile (`api`, `abi`, package) match. It grants no device or screen access.

| Tool | What the managed flow adds |
| --- | --- |
| `android_prepare` | Validates the APK of the chat's module and returns `apk.validated`. Reserves and binds nothing. |
| `android_acquire`, `android_lease` | Optional `apk`, `package`, `profile`, `expect_sha256`: validated before the reservation. If the file changes while waiting, only a reservation created by that call is released. |
| `android_install` | Validates again (same optional arguments), requires the own lease, refuses a file that differs from the one validated for that reservation, and installs a private copy with the verified checksum. |
| `android_deploy`, `android_preview`, `android_scenario` | Validate before reserving, re-check after it and install the verified copy. |
| `android_test_run` (and runs started over REST) | After the build, validates the app APK (path, package, checksum, profile) and the test APK (path, checksum) before any device is selected or reserved. A file that changes while devices are being reserved fails the run and releases only the run's own leases; one that changes later fails that device before `adb install`. Each install reads the verified copy. A failed run reports `error`, and `android_test_runs` adds `next`/`hint`. |

Consent cards, the access policy and leases are unchanged.

After `android_deploy`, `android_preview`/`android_scenario` or `android_launch`
proves that the package is in the foreground, a **GUI binding** is stored per
workspace, chat, serial and instance generation (in memory only). A GUI read must
pass it through `checkGuiPackageAccess` (`lib/android/gui-binding.js`), which
hands the package to the access policy as `allowPackages` and keeps any refusal.
No binding means no read.

Errors carry the next step: `lease-required`/`lease-lost` (take a lease),
`consent-pending` (answer the card), `apk-changed-before-install` (run
`android_prepare`, validate again), other `apk-*` codes (fix or rebuild the APK).

Limits: the preflight needs `aapt2` on the host (`apk-tools-missing` otherwise).
Devices without a managed instance generation use generation 0, so a later read
must still verify the foreground package.

