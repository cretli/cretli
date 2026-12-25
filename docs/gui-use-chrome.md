# GUI Use: Chrome adapter

Agent rules and tool choice: [GUI Use for agents](gui-use-agents.md).

`chrome_gui_*` show the Cretli Chrome extension through the GUI Use contract
(schemaVersion 1, `lib/gui-use/`). Mapping: `lib/browser/chrome-ext-gui.js`;
tools: `lib/mcp/builtin/chrome-ext-gui-tools.js`. They run on the existing
extension protocol: no extension update is needed. The `chrome_ext_*` tools and
their responses are unchanged (see
[chrome-extension-bridge.md](chrome-extension-bridge.md)).

## Enabling

Off by default. Only `CRETLI_GUI_USE_ENABLED=1` in the server environment turns
the four tools on. While off, they stay listed and answer `feature-disabled`
before any policy check, consent card or browser command.

## Tools

| Tool | Arguments | Old command behind it |
| --- | --- | --- |
| `chrome_gui_read` | `tabId`, `mode: text\|wireframe`, `max_chars?`, `max_nodes?` | `chrome_ext_read` |
| `chrome_gui_elems` | `tabId`, `limit?` (default 80, max 200) | `chrome_ext_elems` |
| `chrome_gui_click` | `tabId`, `ref`, `confirm: true` | `chrome_ext_click` |
| `chrome_gui_fill` | `tabId`, `ref`, `text`, `confirm: true` | `chrome_ext_fill` |

Reads return `{ schemaVersion, target, window, view, elements, capabilities,
truncated }`, plus `text` in text mode. Actions return
`{ schemaVersion, status, code?, effect? }` and never the typed text.

`click` and `fill` also take `expect` and `timeout_ms`, the element reads
`remember` and `since`: see [GUI Use effects](gui-use-effects.md).

Access gates, the consent card, the approved-domain and `interact` rules, the
main-frame document scope, redaction and limits are those of the old command.
`fill` refuses text above 10000 characters (the old tool cuts it).

## What each view provides

| View | Elements | Bounds and parents | Needs `interact` |
| --- | --- | --- | --- |
| `gui_read` text | none | no | no |
| `gui_read` wireframe | landmarks, headings, controls, links | CSS px, viewport; parents | no (actions do) |
| `gui_elems` | form fields and buttons | no | yes |

- A wireframe node without a native ref has `actions: []`.
- `fill` is offered for text-like inputs, `textarea`, `select` and nodes with the
  role `textbox` or `searchbox`. Password and hidden inputs are never listed.
- `elems` has no truncation flag of its own: `truncated` is true when the list
  reached `limit`.
- Text mode has no pagination; use `chrome_ext_read` with `offset` for that.

## Refs

A ref (`gui_...`) is bound to the chat, workspace, tab, document and the view it
came from. Each new element view of a tab supersedes the earlier refs of that
chat; a text read does not. Before an action the server reads the view again
(wireframe: the same `max_nodes`; elems: narrowed to the element) and forwards
the native ref only when the same element, with the same role and label, is
still there.

| Situation | Code |
| --- | --- |
| Not a ref of this adapter, including native `e<gen>-<n>` refs | `unknown-ref` |
| Other chat, workspace or tab | `foreign-scope` |
| Superseded view, or the native ref no longer resolves | `stale-view` |
| The document changed between wireframe reads | `stale-generation` |
| Element gone, hidden or relabelled | `element-not-found` |
| Element disabled | `element-disabled` |
| The view offers no such action at all | `capability-unavailable` |
| This element does not offer the action | `action-unavailable` |

The old tools refuse a `gui_` ref with `E_STALE_REF` without forwarding it.
Refs live in server memory: a restart drops them.

Policy and connection errors keep their `E_*` codes. A timeout, disconnect,
cancel or internal error of the click or fill itself returns
`status: "unknown"`: read the page before doing anything again.

## Limitations

- The extension reports no document or window id. The generation is taken from
  the native ref, so a view without refs has generation 0.
- Only the main frame is read and acted on, like in the old tools.
- The page can change between the re-read and the input. A navigation in that gap
  is refused by the extension; a change inside the same document is not detected.
- Labels are page content and may repeat what a custom (non-form) widget shows.
  Values of `input`, `textarea`, `select` and contenteditable are never read.
