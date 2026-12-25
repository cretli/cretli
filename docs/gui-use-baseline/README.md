# GUI Use baseline results

**Status: not collected.** No trial has been run. Do not add estimated or
synthetic values here.

Protocol: [../gui-use-measurement.md](../gui-use-measurement.md). By human
decision of 2026-12-18 the baseline (and the emulator smoke of the fixture app)
is collected in stage 9, on the old tools with `CRETLI_GUI_USE_ENABLED=0`.

Add one `<profile>.jsonl` file with the trial records and one `<profile>.md`
header next to it:

| Field | Value |
| --- | --- |
| Profile name | |
| Date | |
| Repository commit | |
| Fixture version (app `versionName`, commit) | |
| Device or browser, OS version | |
| Operator model and settings | |
| Server flag | `CRETLI_GUI_USE_ENABLED=0` |

## Required groups

At least 20 trials per scenario, path and platform.

| Platform | S1 | S2 | S3 | S4 (old) | S5 |
| --- | --- | --- | --- | --- | --- |
| chrome | open | open | open | open | open |
| android-emulator | open | open | open | open | open |
| android-phone | open | open | open | open | open |

A cell is `open` until it has data, or `N/A: reason` where the old path has no
counterpart.
