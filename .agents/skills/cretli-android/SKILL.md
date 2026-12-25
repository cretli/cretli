---
name: cretli-android
description: Operate an Android emulator or test phone through Cretli android_* tools - wait for the device, lease it, read the app, tap and fill by ref, verify the result. Not for building or releasing apps.
---

# Cretli Android

Use the `android_*` MCP tools to look at and operate an app on a test device.
Discover them by suffix; harnesses may add prefixes. Shared rules for consent,
results and tool choice: GUI Use for agents (`docs/gui-use-agents.md`).
Details: Android devices (`docs/android-devices.md`) and
Android test runs (`docs/android-testing.md`).

`android_wait_dev`, `android_read`, `android_find`, `android_fill`,
`android_wait`, `android_scroll`, `android_tap` with a `ref`, `expect`,
`remember` and `since` need GUI Use (`CRETLI_GUI_USE_ENABLED=1`, off by
default). On `feature-disabled` use `android_screenshot`, `android_tap` with
`x`/`y`, `android_swipe` and `android_text`, and say that you did.

## Flow

1. Pick the device from `android_fleet`. Wait for it with `android_wait_dev`
   and run nothing until `ready` is true; follow `nextAction` otherwise.
2. Take your own lease with `android_lease` (or `android_acquire` for an
   emulator from the pool). A read neither takes nor renews a lease.
3. Start the app with `android_launch`, `android_deploy` or `android_preview`.
   This binds the package; reads work only for that package while it is in front.
   `android_preview` releases its own lease, so lease again before reading.
4. Read with `android_read` (`mode: "wireframe"` adds bounds) or search with
   `android_find`. Reach off-screen content with `android_scroll`.
5. Act by ref, with `expect` naming what should appear or disappear.
6. Verify the final state, then release the lease.

```json
[
  { "tool": "android_fleet", "arguments": {} },
  { "tool": "android_wait_dev", "arguments": { "serial": "emulator-5554", "timeout_ms": 20000 } },
  { "tool": "android_lease", "arguments": { "serial": "emulator-5554", "minutes": 10 } },
  { "tool": "android_launch", "arguments": { "serial": "emulator-5554", "package": "com.example.app" } },
  { "tool": "android_read", "arguments": { "serial": "emulator-5554", "package": "com.example.app" } },
  { "tool": "android_find", "arguments": { "serial": "emulator-5554", "package": "com.example.app", "query": "email" } }
]
```

Use the `ref` values of the latest reply (the ones below are placeholders). A ref
tap invalidates the refs of the device: read again before the next action.

```json
[
  { "tool": "android_fill", "arguments": { "serial": "emulator-5554", "package": "com.example.app", "ref": "gui_from_last_read", "text": "test@example.com" } },
  { "tool": "android_scroll", "arguments": { "serial": "emulator-5554", "package": "com.example.app", "query": "Sign in", "direction": "down", "max_steps": 5 } },
  { "tool": "android_tap", "arguments": { "serial": "emulator-5554", "package": "com.example.app", "ref": "gui_from_last_read", "expect": { "query": "Welcome", "state": "appear" }, "timeout_ms": 15000 } },
  { "tool": "android_wait", "arguments": { "serial": "emulator-5554", "package": "com.example.app", "query": "Loading", "state": "disappear", "timeout_ms": 15000 } },
  { "tool": "android_lease", "arguments": { "serial": "emulator-5554", "release": true } }
]
```

## Results

- `confirmed`: done. `dispatched`: read or wait before claiming anything.
  `unknown`: read first; input may already be on the device, so never repeat
  blindly.
- `lease-required` / `lease-lost`: lease again, then read again.
- `access-denied` on a read usually means no bound app: launch it again. A
  denied consent card is final; do not retry.
- `unsupported-window`: a system or permission dialog, popup or other app is in
  front. Look with `android_screenshot`. A permission or consent question the
  task does not cover is the user's to answer. A shown keyboard does not block
  `android_read`; a ref tap on an element under it returns this code, so hide it
  with `android_key` 4 and read again.
- `state-verification-required`: a person used Live control; take a fresh
  `android_screenshot` before any change.

## Image and Live

```json
[
  { "tool": "android_screenshot", "arguments": { "serial": "emulator-5554" } },
  { "tool": "widget_show", "arguments": { "type": "android", "props": { "serial": "emulator-5554" } } }
]
```

Use `android_screenshot` to judge appearance or when the tree is empty, partial
or unreadable. For movement and animation show the Live card (paste its
`cretli-widget id=` line) and let the user watch; a screenshot cannot prove it.

## Limits

- Text is printable ASCII only (`android_fill`, `android_text`); no Unicode.
- `android_fill` never fills password fields. When the dump shows an empty
  field's placeholder as text without a `hint`, it counts as a value: the tool
  tries to delete it, the text stays, and nothing is typed (`status: "unknown"`,
  `code: "action-unavailable"`). Use `android_tap` on it, then `android_text`.
- Keep `timeout_ms` below the 30 s limit of the stdio bridge.
- Never drive the screen with raw `adb` or `uiautomator dump`: that skips the
  lease, access policy, consent and redaction.
