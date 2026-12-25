# GUI Use: desktop and later systems

**There is no desktop adapter.** Cretli has no tool that reads or controls a
Windows, macOS or Linux desktop. This page describes how one would fit the GUI
Use contract (schemaVersion 1, `lib/gui-use/`), what the repository already
checks and where the limits are.

## What exists

| File | Content |
| --- | --- |
| `lib/gui-use/adapter-template.js` | Read-only template: session checks, window choice, ids, parents, limits. No input dispatch, no native call. |
| `tests/fixtures/gui-use/desktop-sims.mjs` | Simulations shaped like Windows UI Automation, macOS Accessibility and Linux AT-SPI. |
| `tests/fixtures/gui-use/conformance.mjs` | `describeAdapterConformance` (every adapter) and `describeDesktopConformance` (windowed systems). |

```sh
node --test tests/gui-use-contract.test.js tests/gui-use-desktop.test.js
```

The simulations are fictitious data that imitate property names. Passing them
shows that the contract and the template can express these cases. It does not
show how a real system, driver or application behaves, and it does not replace
testing on real hardware.

## Writing an adapter

1. Implement the `backend` of `createAdapterTemplate`: `session()`, `windows()`
   and `nodes(windowId)`.
2. Implement `toElement`: role, label, state flags, actions, bounds and the
   native identity (`key`). Never read a field value into the element.
3. Declare every capability; the template drops actions, bounds and parents
   that are not declared.
4. Pass both conformance functions with a simulation, then repeat the cases on
   the real system.
5. Call `assertGuiUseEnabled()` before any native work and add access policy,
   consent, a lease and a user stop on the server. A ref is only validation.

`platform` is any lowercase id, so a later system needs no contract change.

The template is synchronous. A real adapter is asynchronous: keep the order
(check session, read, check session and window again) and discard the read when
anything changed.

| Native | Windows UI Automation | macOS Accessibility | Linux AT-SPI |
| --- | --- | --- | --- |
| `key` | `RuntimeId` | `AXUIElement` handle kept by the adapter | object path |
| `label` | `Name` | `AXTitle`, else `AXDescription` | accessible name |
| `click` | Invoke, Toggle or SelectionItem pattern | `AXPress` | `Action` interface |
| `fill` | writable Value pattern | settable `AXValue` | `EditableText` |
| password | `IsPassword` | `AXSecureTextField` | role `password text` |

The simulations cover only `Invoke`, `Value`, `AXPress`, `Action` and the text
equivalents.

## Windows, monitors and scale

- A snapshot describes one window. `windows()` is an adapter method, not part of
  the wire contract: it has no window title, order or focus, and there is no
  monitor object.
- `target` is the desktop session. Refs are bound to their window: reading one
  window keeps the refs of another, and a ref used for another window is
  `stale-view`. A closed window is also `stale-view`.
- Negative coordinates are valid: a monitor left of or above the primary one.
- `bounds` always name `unit` and `coordinateSpace`; `scale` belongs to the
  element, so monitors may differ. Do not convert between adapters.

| System | Coordinates to report | Limits |
| --- | --- | --- |
| Windows | `px`, `screen`, `scale` = DPI / 96 | The process must be per-monitor DPI aware, otherwise Windows virtualizes the values. |
| macOS | `pt`, `screen` from the primary display's top left, `scale` = backing factor | The adapter derives the factor from the display; AX does not report it. |
| Linux X11 | `px`, `screen`, toolkit or monitor scale | AT-SPI reports no scale and toolkits differ. |
| Linux Wayland | `px`, `window` | No global window positions. Never report window coordinates as `screen`. |

A window that spans two monitors has no single correct scale. Bounds are
informative: an action must address the revalidated element, never a stored
coordinate.

## Focus

Focus is the `focused` state flag of an element; only the focused window has
one. Moving focus does not make a ref stale. A future input path must check
focus again just before it types, activate the window only with consent and
report `unknown` when focus moved during the input. None of that is implemented
or simulated.

## Permissions and session

| Situation | Code | Retry |
| --- | --- | --- |
| Accessibility permission missing or withdrawn | `access-denied` | never; the user grants it |
| Locked screen, no logged-in session, accessibility bus or service down | `target-unavailable` with `retryAfterMs` | after delay |
| Window the system protects | `unsupported-window` | after another read |

The session `generation` must grow on every restart and every permission change,
also one undone between two calls, so that old refs end as `stale-generation`.
The host builds the scope for resolving a ref from a fresh read, never from the
stored one.

Real limits an adapter has to report rather than work around:

- Windows: UIPI blocks a normal process from elevated windows; the secure
  desktop (UAC, lock screen) is not reachable; a disconnected remote desktop
  session has no usable UI.
- macOS: the Accessibility (TCC) permission is per application and only the
  user grants it; secure input blocks keyboard events; screen capture needs a
  separate permission.
- Linux: AT-SPI needs the accessibility bus, and applications that do not
  publish a tree are invisible; Wayland gives no global input or capture without
  a compositor portal.

Custom-drawn content (canvas, games, some frameworks) may expose no elements.
The result is then an empty or partial view, not a failure to guess around.
