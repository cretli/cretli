# JavaScript debugger (`browser_dbg_*`)

Every call takes `browserSessionId` and `browserTabId` (from `browser_open`,
`browser_sessions`, `browser_tabs`). Breakpoints and pauses belong to one tab.
A paused tab is frozen for the user too.

| Tool | Extra arguments | Plan / ask / review |
|------|-----------------|---------------------|
| `browser_dbg_state` | none | allowed |
| `browser_dbg_stack` | `callFrameId?` | allowed |
| `browser_dbg_scopes` | `callFrameId?` | allowed |
| `browser_dbg_src` | `scriptId` | allowed |
| `browser_dbg_set_bp` | `url`, `lineNumber`, `columnNumber?`, `condition?`, `confirm: true` | denied |
| `browser_dbg_del_bp` | `breakpointId`, `confirm: true` | denied |
| `browser_dbg_pause` | `confirm: true` | denied |
| `browser_dbg_resume` | `confirm: true` | denied |
| `browser_dbg_watch` | `expression`, `callFrameId?`, `confirm: true` | denied |

## Flow

1. `browser_dbg_state` - note whether the tab is already paused and which
   breakpoints exist. Remove only the ones you add.
2. `browser_dbg_set_bp` with the script URL and a **0-based** `lineNumber` in the
   served script (at most 20 breakpoints). Keep the returned `breakpointId`;
   `locations` carry the `scriptId`. Or `browser_dbg_pause`, which stops at the
   next JavaScript statement, so an idle page stays `running`.
3. Trigger the code (`browser_input` or `browser_navigate`), then poll
   `browser_dbg_state` until `paused` is true. A `browser_input` that hits a
   breakpoint may not return promptly, or may fail with `locator-failed` while
   the page is paused, although the event already reached the page. Read
   `browser_dbg_state` before retrying; a blind retry can repeat the action.
4. `browser_dbg_stack` - frames with `callFrameId`, `url`, `location.scriptId` and
   `original` (source-map position, when available). Not paused: an empty list,
   or `debugger-not-paused` once the debugger is attached.
5. `browser_dbg_scopes` - bounded, redacted variables of the top frame or of
   `callFrameId`. An unknown id falls back to the top frame, so copy it exactly.
6. `browser_dbg_src { scriptId }` - redacted source, capped; check `truncated`.
7. `browser_dbg_watch` evaluates the expression **in the page** and can have side
   effects. It needs an active pause. Use read-only expressions and do not use it
   to read secrets.
8. `browser_dbg_resume`.

The server resumes a pause by itself after about 60 seconds, so frames can be
gone when you read them; pause again instead of assuming the old state. A main
frame navigation resumes and drops frames and scripts, so take new
`callFrameId` / `scriptId` values afterwards. Breakpoints are not removed by it.

## Cleanup (also after an error)

1. `browser_dbg_del_bp` for every breakpoint you set.
2. `browser_dbg_resume` if the tab is paused.
3. `browser_dbg_state` - confirm `paused: false` and that none of your
   breakpoints is listed.

The auto-resume is not cleanup: a left breakpoint freezes the user's next click.
There is no detach tool. Closing the session detaches the debugger, but close
only a session you created for this.
