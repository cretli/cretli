# Mixed project profiles and finite scenarios

The module manifest remains version 1. Existing Android, Web, firmware, USB,
logs and real OTA operations retain their existing entrypoints. New optional
fields separate three independent dimensions:

| Field | Meaning | Examples |
| --- | --- | --- |
| `languages` on a module | Source language labels | `csharp`, `cpp`, `kotlin` |
| `platforms` on a module | Platform labels, independent of navigation | `dotnet`, `linux`, `android`, `web`, `esp32` |
| `executionTarget` on a run profile | Where this operation executes | `host`, `browser`, `android-device`, `esp32-device`, `simulation` |

Language/platform lists are bounded free text, not navigation categories.
Capabilities still select existing panels. Existing `target` remains a legacy
informational label and never selects a device, folder or production environment.
Execution bindings are optional; old command profiles retain their previous
shape. No generic profile command is executed by the scenario HTTP endpoint.

## Examples and profile bindings

`docs/examples/project-platforms.js` exports `platformProfiles(repoFolder)`,
`platformTasks` and `platformApps`. Pass an explicit absolute repository path,
save the manifest via the existing project modules API, put the tasks in
`.vscode/tasks.json`, and register the Apps in `.cretli/apps.json`. These are
examples for project-owned sources/toolchains, not installers. Linux's example
expects an already configured CMake `build` directory and `build/worker` target.
The .NET example expects a project in `services/dotnet`. No SDK download occurs.

- `operation: task` binds a build/test profile to an existing `taskLabel`.
  Run these labels in the existing Tasks panel. Firmware compilation also
  remains a project Task; scenarios cannot execute task profiles.
- `operation: app` binds a `kind: run`, `executionTarget: host` profile to an
  existing `appId`. Start/stop and process output use Apps and its existing Tasks
  run. The profile does not create another process manager.
- `operation: logs`, `kind: logs` references that same App. Inspect its mapped
  task run in the Tasks panel for output; this is a binding, not a second log
  transport or a new logs HTTP endpoint.
- `operation: esp32-dry-run`, `kind: test`, `executionTarget: simulation`
  references `firmwareProject`. Its module path must resolve to
  `firmware/esp32/<firmwareProject>` in that module's registered repository.
  It performs local validation only. It never falls back to a live board.

`mixedProject(repoFolder)` defines Android, Web and ESP32 modules in one tree.
Its Android `simulation` profile represents a project-owned host fixture for
an Android integration boundary, not an emulator launch or APK install. Supply
local fixture Apps `web-fixture` and `android-fixture` when trying this example;
the executable test creates its own HTTP fixtures using the real Apps launcher.
Replace fixture profiles explicitly for other workflows; this trial endpoint
never accepts a device action. The Web module can also use its existing preview
profile independently.

## Run contract

Persist `scenarios: [{ id, steps: [{ id, moduleId, profileId, dependsOn }] }]`
in `moduleManifest`. Steps execute in array order. Dependencies must refer to
previous steps; forward references, cycles and task/flash profiles fail
validation. Every App step waits for Apps readiness before any later step.
Port readiness requires an owned listener and successful declared `healthPath`;
a running App with no ports is start-ready, without an application healthcheck.
The 30-second budget per App step covers status, startup (including Task
dependencies) and readiness together. Before cleanup the runner rechecks the
run identity and readiness of every App step. An observed worker crash fails
the trial even if its initial start succeeded.

`POST /api/projects/:id/scenarios/:scenarioId/run` executes the saved scenario
and returns a finite result with `runId`, project/workspace identity, step
results, validation plans, blocked step ids and cleanup outcomes. Send the
normal signed-in human session and `X-Cretli-CSRF` token, with an empty body.
The route is registered after the existing auth/CSRF middleware and Apps boot.
Widget, MCP integration, agent and Browser preview sessions cannot run it.
Bodies and query parameters cannot override paths, execution mode or scope.

Before starting any App, the runner confines all module paths to the project's
registered repositories and preflights firmware layouts (bounded manifest,
fixed names/addresses, safe sizes and paths). Unsafe paths, missing parts,
symlinks escaping the release and oversized files therefore start no processes.
Checksums are checked at the ordered firmware step. A bad hash fails that step,
blocks later steps, and cleans up earlier owned Apps. All failure responses from
the validator include a proposed local operation plan and `validation.ok: false`.

Only local, non-external Apps with loopback ports are allowed. The endpoint does
not open Browser, expose LAN ports or change existing consent/profile guards.
Overlapping scenarios in a repository are refused while active. Runtime keys
use the lexical absolute registered repository path, just like Apps and Web;
real paths are used only for filesystem boundary checks. A repository registered
through a symlink therefore shares its existing Apps run and reservations.
Apps reserves all referenced ids for the scenario, so concurrent starts and Web preview
borrowing fail with `scenario-busy`. Restart and takeover check the reservation
before stopping or signaling anything and hold an acquisition lock across
asynchronous work. Previously running Apps are reused and
never stopped. Every App started by this run is cleaned up in reverse order on
success, error or HTTP disconnect, with Apps checking `expectedRunId` immediately
before stopping. HTTP cancellation and the step deadline propagate into Apps
startup and its private dependency tasks; startup awaits termination before
releasing the reservation. Shared tasks are never signaled. A replacement run
is preserved, including against a delayed exit callback from the previous run.

Scenario cleanup waits up to three seconds per resource for the owned task's
exit event, process exit and declared port release. The wait has a separate
cleanup budget and is not cancelled by the disconnected HTTP client. A
non-terminating process or unavailable port confirmation reports
`app-cleanup-timeout`, fails the trial and retains a still-live task in Tasks for
manual recovery; it does not report successful cleanup or signal another
listener. Ordinary Apps stop retains its previous immediate behavior. There is
no takeover, signal escalation or automatic retry of a device operation.
Results are returned to the caller, not persisted as a new run store. Apps
status refreshes carry a per-workspace runtime revision. A shared refresh that
predates a mutation, or omits a newly watched workspace, is refreshed before
returning a forced status to scenarios and Web previews.

## Add another platform

Add language/platform labels to a module and bind task/app/log profiles to the
existing Tasks/Apps mechanisms. Use existing capability panels (`other` if no
specialized panel applies); navigation needs no platform-specific branch.
A new privileged operation needs a separate reviewed adapter and permission
flow; adding a platform label cannot grant execution or device access.
The generic editor preserves metadata, execution bindings and scenarios.
Editing/removing referenced module/profile ids requires updating the scenario
in the manifest as well; dangling references are rejected, not silently deleted.

## Verification

`node --test tests/project-scenarios.test.js` runs the production HTTP route,
auth/CSRF/widget middleware and real Apps task launcher against fictional
releases and owned temporary processes. A fresh Node module graph injects traps
at OTA service/transport, endpoint resolution, private token store, USB/token,
device HTTP and non-fixture build-launch seams. All traps must stay at zero for
valid, missing-part, bad-hash and hostile-layout cases. The suite also checks
readiness timeout, preexisting run preservation, reservation ownership, Web
borrowing refusal, stale run cleanup and editor round trips.

`tests/apps-scenario-lifecycle.test.js` covers F1–F6 with controlled refresh
barriers, reserved mutation entrypoints, a symlinked repo, a worker crash during
the next step, real long dependency cancellation/timeout and HTTP disconnect,
immediate retries after port cleanup, and honest cleanup timeouts for a process
that ignores PTY stop. Only temporary fixtures and owned processes are used.
