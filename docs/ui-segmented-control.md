# Segmented controls

`app_front/components/ui/cr-segmented-control.js` is the shared primitive for a
compact, mutually exclusive choice. Import `components/ui/index.js`, or the
component directly for a small entry point. Keep its native option buttons as
direct children and provide a translated accessible label:

```html
<cr-segmented-control value="list" aria-label="View">
  <button type="button" value="list">List</button>
  <button type="button" value="map">Map</button>
</cr-segmented-control>
```

In Lit, bind `.value` and listen to `@cr-segmented-change`. The bubbling, composed
event carries `{ value }` and fires only when a user changes the selection.
Assigning `.value` programmatically updates the highlight silently, which is
suitable for restoring preferences, cross-tab synchronization and live data.
Consumers own their application state and persistence; the primitive owns its
interaction and appearance.

The component provides a sliding highlight, pointer dragging with capture and
cancellation, selection ticks through `lib/haptics.js`, Left/Right/Home/End
navigation, roving focus and `aria-pressed`. Disabled and hidden options are
skipped. Haptics follow the browser setting and device support; reduced motion
disables both movement and ticks. Resize and label changes reposition the
highlight, including after a hidden sidebar becomes visible.

Use `compact` for tight spaces. The default height follows
`--cr-control-height`; override `--cr-segment-height` locally if needed. Style
placement on the host, keeping the option button skin in the primitive. The
shadow parts are `control` and `thumb`. Broad parent selectors must exclude the
slotted buttons so they do not override the shared skin.

For icon-only options, give each button a translated `aria-label` and `title`,
and mark its icon `aria-hidden="true"`. Use attribute translations instead of
`data-i18n` on the button, so translating its label preserves the icon.

Current consumers:

- Sidebar: Chats / Todo / Files / Documentation / Settings, Workspaces / All / Agents, and Todo sections.
- Plans: List / Map.
- Context chart: Total / Composition and call ranges.
- Watcher: timeline ranges.
- Todo notes: Edit / Preview.

Keep the element mounted when refreshing its content. The chart replaces only
its plot body, and the Watcher dashboard keeps its control in a stable Lit
template. Rebuilding the control on each change would drop keyboard focus and
interrupt the slide.

For tabbed content, `cr-tabs[variant="segmented"]` composes this primitive while
keeping the `cr-tabs-change`, `select()`, `restore()` and workspace storage
contracts. Its native tab buttons use `data-tab` and `aria-selected`. Use this
variant without the `.cr-tabs` underline class. Live `setCount()` updates display
rounded number badges, preserve translated labels and resize the highlight.
Hidden sections remain part of the control so a later count can reveal them.

Use `scrollable` on either primitive when labels must stay at their full width,
as in the Todo sidebar. Overflow scrolls with touch, a trackpad, the mouse wheel
or mouse dragging. Dragging an inactive option pans the row without changing
its selection. Dragging the active option moves its background to choose another
section, with automatic scrolling near either edge to reach hidden options.
Releasing commits once; cancellation restores the selection. Clicking or
keyboard navigation selects a section and brings it into view. The default
fixed-width control keeps its drag-to-select interaction.
Scrollbars stay hidden; the row remains scrollable with all of these inputs.

Default `cr-tabs` and `.cr-tabs` retain underline navigation. Scrolling option
pickers (`cr-swipe-picker`) retain their own contract.

The sidebar workspace icon uses `cr-swipe-picker[icon-only]` with a slotted
workspace marker. Its `cr-vstep` event and Up/Down keys select adjacent enabled
workspaces without wrapping; each handled step has shared haptic feedback. The
selection changes this tab's workspace context, preserving the global default.

The main header shows the active workspace's shared marker beside the chat title;
the full workspace and chat names remain in its tooltip and accessible name.
The title supports the same short vertical drag steps for chats:
up opens the next chat and down opens the previous one, without wrapping. The
sidebar supplies the current view's filtered and ordered chat trees, including
when the drawer is closed. Workspace collapse and row caps do not limit this
navigation. Each drag snapshots the sequence so opening chats cannot reorder it
mid-gesture in the most-recently-opened view. A tap still opens the chat panel.

Browser coverage: `tests/e2e/segmented-control.spec.js` checks interactions,
haptic preferences, reduced motion, geometry, live refreshes and both real
sidebar switches.
