# Chat widgets

Chat widgets are cards shown inside a chat (`widget_show`, or a
`cretli-widget id=<id>` line the agent copies from a tool result). The UI side
renders them; the server side owns the contract.

- Server: instance store and type registry in `lib/chat-widgets/registry.js`
  (`listChatWidgetTypes()` returns the built-in types; `isServerOnlyChatWidgetType`
  marks types that `widget_show` refuses). Props are small references, at most
  `MAX_WIDGET_PROPS_BYTES` (4096), never snapshots of live domain data. Full
  contract: `docs/chat-widgets.md`.
- Host element: `cr-chat-widget` (`app_front/features/chat/widgets/cr-chat-widget.js`),
  created with `data-widget-id` by `features/chat/history/views/toolBlocks.js`
  for both markers and MCP App views. It is a **domain** component and never
  goes in the UI barrel.
- Per-type views live in `app_front/features/chat/widgets/<type>/` (for example
  `todo`, `decision`, `usage`, `settings`, `consent`, `secret`, `app`, `archive`,
  `desktop`, `android`, `externalAction`, `custom`, `sandbox`). A new built-in
  type needs a registry entry, a view folder, `t('key')` strings in both
  dictionaries and a note in `docs/chat-widgets.md`.
- Compose cards from shared primitives (`cr-bar-button`, `cr-meter`,
  `cr-skeleton`, `cr-collapsible`, `cr-dropdown-menu`, …) and `var(--cr-*)`
  tokens; a card must look right in dark and light themes and at a narrow
  width ([mobile](mobile.md)). Use `cr-skeleton` while the instance loads.
- One card look: the header, title, action row and muted text come from
  `cardContentStyles` in `components/ui/cr-card.js` (`.head`, `.title`,
  `.actions`, `.muted`). Cards that wait for a human answer (`consent`,
  `secret`, `externalAction`) use the tinted `actionHeaderStyles` header.
  Form controls are `cr-bar-select`, `cr-checkbox`, `cr-bar-input`,
  `cr-bar-button`, `cr-meter`, `cr-alert`, never raw `<select>`, checkbox or
  `<progress>`; `tests/e2e/chat-widgets-look.spec.js` checks this.
- A row menu is one `cr-dropdown-menu` mounted in the body and imported on use
  (`_toggleMenu` in `cr-todo-widget.js`); helper buttons are
  `cr-bar-button size="small"`.
- Light-DOM content sits inside `.sdk-rich-md`, whose `:first-child` rule resets
  `margin-top`: space with `gap` or `padding`, not a top margin.
- State arrives over the widget socket (`widgetSocket.js`, `widgetState.js`);
  a settled card reads its server-written `resolution`, so never keep outcome
  state only in the DOM.
- Custom (user-installed) widgets, `custom:<id>`, run in a sandbox
  (`features/chat/widgets/sandbox/`); never inject their markup into the
  app DOM. Embedding Cretli itself in another page is a different thing: the
  `embed-widget` entry (`app_front/embed/widget.js`, `docs/widget-embedding.md`).
- The Settings widget-installations panel (`features/widgets/views/widgetPanel.js`)
  is an ordinary Settings screen built from `cr-bar-*`, `cr-checkbox` and `.cr-row`.
