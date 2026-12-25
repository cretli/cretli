# GUI Use: effect checks and view differences

Shared by the Android and Chrome adapters (`lib/gui-use/effect.js`,
`view-diff.js`, `view-cache.js`). Everything here needs
`CRETLI_GUI_USE_ENABLED=1`.

## Waiting for the effect of an action

`android_tap` (with a ref), `android_fill`, `chrome_gui_click` and
`chrome_gui_fill` take an optional
`expect: { query, role?, state: "appear" | "disappear" }`. `query` is a
case-insensitive substring of a sanitized label or name. After the input the
server only reads until the condition holds or the time is up. It never sends
the action again.

| `status` | Meaning |
| --- | --- |
| `dispatched` | Input was sent. Without `expect` nothing is verified. With `expect`: the condition holds, but it already held before, or the earlier view was incomplete (`effect.met: true`). |
| `confirmed` | The condition holds after the action and provably did not before. A Chrome `fill` whose value the extension read back is always `confirmed`, also with `expect`: then `effect.met` alone tells whether the condition holds. |
| `unknown` | The outcome is not known: the input may or may not have had its effect. `code: "timeout"` when the condition was not met in time. Read before doing anything else; do not just repeat. |

The result adds `effect: { met, waitedMs, heldBefore?, changes?, fullRead?, view? }`:

- `changes: { added, changed, removed, truncated }`, at most 50 each. `added`
  and `changed` carry new refs; `changed` lists which `fields` differ. New refs
  replace the earlier ones of that window or tab; with nothing added or changed
  the earlier refs stay.
- `fullRead` with `view` (a whole snapshot) replaces `changes` when there is no
  basis to compare: `window-changed`, `generation-changed` or `partial`.
- After a refusal during the wait (lease, access, Live takeover, stopped
  extension) no screen content is returned, only `status: "unknown"`.

Time: on Android `timeout_ms` bounds the action and the wait together (default
15000). Chrome `timeout_ms` bounds the wait (1000-30000, default 10000). The
stdio bridge cuts a request after 30 s.

## Comparing reads

`android_read`, `chrome_gui_elems` and `chrome_gui_read` (mode `wireframe`)
take `remember: true`, which adds a `baseline` token, and `since: <baseline>`.
With a valid base the reply is `{ schemaVersion, baseline, changes }`.
Otherwise it is a full read with `fullRead`: `no-base` (unknown token, other
chat, target, package or kind of read, restart, invalidation), `expired`,
`generation-changed`, `window-changed`, `access-changed` or `partial`.

Kept views: one per chat, workspace, target and package or read kind, at most 64
per adapter, 2 minutes, at most 1000 elements and 100000 label characters. A
larger view is not kept and the reply has no `baseline`. They live in memory and
hold only sanitized role, label, name and state flags.

A base is dropped on another instance or document generation, another window or
rotation and after a refused read. On Android also on a new lease allocation,
human Live control and a republished package binding. On both platforms on any
stored access change, also one undone before the next read: domain permissions,
kill switch, user stop, pairing, browser workspace consent, workspace
membership, the device registry, device releases and emulator assignment. That
counter (`lib/gui-use/access-revision.js`) is server-wide, so a change for one
target makes every kept base answer `access-changed`. An access change during a
wait gives a full `effect.view` with `fullRead: "access-changed"`. Human Live control still requires a fresh `android_screenshot` before the
next change; no read or wait here lifts that.

## Privacy

A diff has no field for a value, its length or a digest, so a changed value
alone is not a difference. Earlier entries are redacted again with the values
hidden in the current view and, after a fill, with the typed text.

## Limitations

- Android has no lasting element id: an element is "changed" only at the same
  place in the tree and on screen; otherwise it is removed and added.
- Chrome effects and `expect` use a wireframe of at most 500 nodes: controls,
  headings, landmarks and links. Plain text in other nodes is not seen (use
  `chrome_ext_wait` with `text`). A larger page is `partial`: no `confirmed` for
  `appear` or `disappear` on an incomplete earlier view.
- A Chrome view without any native ref has no document generation and is never
  kept.
- Access changes are seen only when this server stores them: a site permission
  withdrawn and restored inside Chrome itself, or a `data/` file edited by hand,
  is not noticed between two calls.
- Coordinate taps (`android_tap` with `x`, `y`) take no `expect`.
- "Confirmed" means the condition appeared after the action, not that the
  action caused it.
