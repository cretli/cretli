# Android visual comparisons

Android Lab keeps the existing execution and consent paths. The automation levels are:

1. On demand: request a thumbnail of a selected device. This is not a test pass.
2. Launch and capture: configure a `smoke` suite with `monkeyEvents: 0`, or use `android_preview` for interactive work. Only test-run screenshots enter test-history comparisons.
3. Full scenarios: execute a named `flow` or `instrumentation` suite with `android_test_run`. The same runner performs policy checks, consent, lease renewal, fresh human-use checks, crash/ANR collection and restoration.

Select the phone and tablet from the existing fleet. Repeat the suite for each named configuration profile, for example:

```json
{
  "profiles": {
    "phone-light": { "api": "26", "theme": "light", "orientation": "portrait", "fontScale": "1.0" },
    "tablet-large": { "api": "35", "theme": "dark", "orientation": "landscape", "fontScale": "1.5", "language": "pl" }
  }
}
```

This is a fragment of `.cretli/android-test.json`; existing build, APK and suites fields remain required. Profiles are chosen in Android Lab or through `profile` on `android_test_run`. Settings are restored even after failure. `language` uses app-locales and therefore needs platform support (normally API 33+). An unavailable setting fails rather than claiming coverage. `api` is a minimum compatibility requirement, not proof that the exact minimum API was tested: use an actual device/emulator at that API and inspect `min-sdk-not-covered` warnings. Fleet selection and profiles form an explicit matrix; there is no automatic creation of every permutation or unattended scheduling.

## Compare retained runs

Use `android_compare` or authenticated, CSRF-protected `POST /api/devices/android/compare?workspaceFolder=...`:

```json
{
  "beforeId": "<test-run UUID>",
  "afterId": "<test-run UUID>",
  "masks": [{ "x": 0, "y": 0, "width": 100, "height": 30 }]
}
```

Android Lab has the same two-run picker and a JSON mask field. Rectangles use screenshot pixels and apply to both images; overlapping pixels count once. Mask only known variable regions such as the clock. Full-image masks, invalid rectangles and masks outside the image yield explicit reasons; no all-masked image passes.

Each screenshot records the observed Android resource configuration (including device size/density, locale, orientation and night mode), font scale, API, model, app locales and package. Comparison requires matching nonempty metadata, suite and immutable workspace/module target. Older screenshots without metadata are `skipped`, never guessed compatible. Images from different resolutions/configurations must be inspected separately. Comparison uses exact RGBA pixel equality; antialiasing and animation can therefore cause differences requiring human judgement.

The report contains `changed`, `equal`, or `skipped` per screenshot, changed/compared/masked pixel counts, and authorised before/after/diff references. `requiresReview` remains true even for equal images. The baseline is never accepted, overwritten, or updated. Red opaque pixels in the transparent diff identify changes outside masks. Missing devices, missing files, incompatible configuration and decoder failures carry reasons and cannot become `equal`. A report may contain both changed and skipped rows: inspect every row.

Only PNG artifacts resolved through test-history can be read. Limits: 12 MiB encoded PNG, 8 million decoded pixels per image, 32 images per request and 32 masks (coordinates up to 8192). Remaining images are skipped with `compare-image-limit`. Generated diffs live in the after-run artifact directory and use the existing authenticated artifact route. The last ten reports are stored on that run. Existing history count/byte retention applies to inputs, diffs and reports; comparisons do not pin runs. An evicted reference is unavailable, including in an older report. Repeating comparisons can therefore trigger normal retention.

## Verifiable UI checks and limits

Flow scenarios support:

```json
[
  { "action": "assertBounds", "id": "save", "width": 1080, "height": 2400 },
  { "action": "assertAccessible", "id": "save" },
  { "action": "screenshot", "name": "save-screen" }
]
```

`assertBounds` verifies that the selected UIAutomator node has positive bounds fully inside the explicit pixel viewport. `assertAccessible` verifies a nonempty text or content description on the selected node. Both fail explicitly when the node is absent. These are narrow assertions: they do not prove absence of text ellipsis, clipping within a node, contrast problems, descendant labels, TalkBack order or all accessibility failures. Use exact expected-text assertions, instrumentation and manual checks for those cases. Runner crash and ANR evidence remains part of the test result; pixel equality does not override a failed execution or a manual/skipped step.

The deterministic regression suite uses real PNG decoding and test-history, simulated ADB only for runner integration, and real MCP/REST callsites. It does not certify a physical phone, tablet or real AVD rendering.

### Identity, defaults and execution safeguards

REST comparisons require a `chatId`; MCP derives the chat from its session. The
server resolves the current project/module identity from that chat and checks it
against each run before decoding or writing artifacts. Request-provided target
objects are ignored. New runs without a module store a comparison identity for
the root workspace. Legacy runs without an attributable identity are skipped
with `compare-target-metadata-missing` and are not modified; a foreign project is
rejected, including when two projects share a filesystem folder.

A missing `font_scale` row uses Android's platform default 1.0; an invalid or failed
read is unknown, not a default. Raw absence remains distinct and is restored using
`settings delete`. Rotation rows are likewise restored exactly, including absence.
Natural display dimensions select the requested rotation, and the observed surface
rotation must match. Missing observations fail rather than claim coverage.

Pixel work yields between chunks of at most 16384 pixels and only one comparison
is admitted at a time (`compare-busy` otherwise); the image and mask limits above
remain unchanged. The status comparison table remains available if image comparison
fails or masks are invalid. Execution status is displayed separately from pixel
equality, including crashes/ANRs and overall skipped reasons.

UIAutomator often clips reported bounds to the visible screen. Consequently,
`assertBounds` can pass for visually clipped content: it only checks reported
coordinates against the explicit viewport and is not an automatic clipping detector.
