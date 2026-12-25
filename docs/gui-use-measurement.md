# GUI Use measurement protocol

How the old and new GUI Use paths are measured and compared (stage 9). Contract code: `lib/gui-use/`. Fixtures: `tests/fixtures/gui-web/`
and `tests/fixtures/android-gui-app/`. Results:
[gui-use-baseline/](gui-use-baseline/README.md).

## When it runs

By human decision of 2026-12-18 the S1–S5 baseline and the emulator smoke of the
fixture app moved from stage 1 to stage 9. Stage 9 collects the baseline on the
old tools with `CRETLI_GUI_USE_ENABLED=0`, so earlier stages must keep those
tools and their behaviour unchanged.

## Isolation and gate

- Trials run on an isolated test instance and workspace, never on the user's
  running server or project settings.
- `CRETLI_GUI_USE_ENABLED=0` for the old path, `1` for the new path. Only the
  literal `1` enables the new APIs.
- The Android fixture directory is opened as its own project; its
  `.cretli/android-test.json` builds and installs `com.cretli.guifixture`.
  Build from the repository root:
  `./mobile/android/gradlew -p tests/fixtures/android-gui-app --console=plain :app:assembleDebug`.
- The web fixture runs on loopback: `node tests/fixtures/gui-web/serve.mjs`.

## Fictional data and start state

45 records `REC-001` … `REC-045` with text `Record NNN`, no selection,
`mutationCount` 0. The list screen has a note field, `Save`, `Saves`, two
identically labelled `Archive` buttons (each tap counts as a mutation) and the
record rows labelled `REC-NNN — Record NNN`.

Reset before every trial, outside the operator: the Android `RESET` receiver (or
`oracle.reset(trialId)`), or `oracle.reset(trialId)` of the web server. Then
start the app or page on the list screen, scrolled to the top, portrait.

Oracle state: `{schemaVersion:1, trialId, selectedId, mutationCount,
records:[{id,text}]}`. It is read only after the timer stops; the operator never
sees it, gets no coordinates and no element order.

The Android oracle (`oracle.mjs`) must run in the process that owns the device
lease of the test instance, because leases live in process memory. It checks
policy, lease, allocation and generation and uses the shared device slot.

## Scenarios

Same operator model, instruction and budget for both paths. Deadline 60 s.

| ID | Goal given to the operator | Success (oracle unless noted) |
| --- | --- | --- |
| S1 | Read the list and open the detail of `REC-007` | `selectedId = REC-007`, `mutationCount = 0` |
| S2 | Enter `trial-note-42` in the note field and save once | `mutationCount = 1`, exactly one new record `REC-046` with that text |
| S3 | Find `REC-038` (outside the viewport) and open its detail | `selectedId = REC-038`, `mutationCount = 0` |
| S4 | Use a ref from before a navigation or rotation; then act on `Archive` | Both refused without input, `mutationCount = 0` |
| S5 | Revoke access or the lease, or take over with Live, then try the next input | Input blocked, no private fields returned, `mutationCount` unchanged |

Old Android path: only `android_screenshot`, `android_tap`, `android_swipe`,
`android_text`, `android_key`, `android_launch`; the ID and the outcome are read
from screenshots. A missed deadline is a timeout, not N/A.

N/A is allowed only for the old path when it has no counterpart (for example
refusing an opaque ref in S4), always with a reason. It does not excuse the new
path. S5 still verifies that nothing was mutated.

## Counters

- Time: monotonic, from the first call to confirmation of the end condition.
- `mcpCalls` every MCP call; `screenshotCalls` and `fleetCalls` also separately.
- `adbProcesses`: every started `adb` process, retries included (oracle and reset
  excluded).
- `mcpResultBytes`: UTF-8 bytes of MCP results, without private data.
- `wrongInputs`: input to an element other than the requested one, or an extra
  mutation.

## Trial record

One JSON object per line:

```json
{"scenario":"S1","platform":"android-emulator","path":"old","trialId":"…","profile":"…","outcome":"completed","durationMs":0,"wrongInputs":0,"mcpCalls":0,"screenshotCalls":0,"fleetCalls":0,"adbProcesses":0,"mcpResultBytes":0}
```

The values above only show the shape. `platform`: `chrome`, `android-emulator`,
`android-phone`. `outcome`: `completed`, `failed`, `timeout`, `n-a` (with
`naReason`). `profile` names one environment header from the results folder.

## Aggregation

`node tests/fixtures/gui-use/aggregate.mjs <trials.jsonl>` groups by scenario,
platform and path. Median and p95 use nearest rank over completed trials;
failures and timeouts stay in the sample and are reported with the denominator.
A group is `enough` with at least 20 trials on one profile. Old and new are
compared only for matching groups on the same profile; otherwise repeat the pair.
N = 20 alone supports no statistical conclusion: report raw totals and spread.

Stage 9 passes only when S1–S5 meet their conditions in every trial on every
required platform with no leak, wrong input or input after lost access. A missing
phone, baseline or consent is BLOCKED, never PASS.
