# Layout recipes (`app_front/css/cr-recipes.scss`)

Layout is CSS, not Shadow Lit wrappers. New screens compose:

- `.cr-page` — flex column that fills the panel (min-height 0, overflow hidden)
- `.cr-page-body` — `flex: 1; min-height: 0; overflow: auto`
- `.cr-page-footer` — sibling of the body, never inside the scroll box
- `.cr-field` / `.cr-field-label` / `.cr-hint` — label + control
- `.cr-card` — compact card (2px radius)
- `.cr-row` — input + button on one line
- `.cr-check` — native 16px checkbox + label (or use `cr-checkbox`)
- `.cr-sort-list` / `.cr-sort-row` — sortable rows with a drag handle
  (`.harness-setup-drag`), wired by `initHarnessOrderDrag` (`rowSelector`,
  `handleSelector`, `containerSelector` options)
- `.cr-tabs` / `.cr-tab` — underline tabs (`0.55rem 0.85rem`), not 44px chips
- `.cr-status` — save/status text
- `.cr-form` — opt-in wrapper: native `input`/`select`/`textarea` inside it match
  `cr-bar-input` through the shared field tokens (`--cr-field-bg`,
  `--cr-field-border`, `--cr-field-border-hover`, focus uses
  `--cr-field-focus-border`; disabled, `--cr-control-height`,
  `--cr-font-size-sm`). No `!important`; the legacy mobile 16px rule on
  text/password inputs stays, select/textarea get 16px under 768px. Light theme
  is overridden with higher specificity. Never restyles natives under `.cr-field`.
- `.cr-section-title` — small uppercase heading (1–3 words)
- `.cr-input-group` — input + `.cr-input-unit` + `.cr-hint` on one line

Verify a recipe class exists in `cr-recipes.scss` before using it.

## Settings footers

Reference: Settings Workspace. Settings footers share one mechanism: a
`.cr-page-footer` that is a sibling of `.settings-sections` carries
`data-settings-footer-for="<tab>[ <tab>…]"` and
`app_front/features/settings/settingsFooters.js` toggles `hidden` for the active
tab (no per-tab `:has()` rules). A footer holds only buttons that save the tab's
settings; entity actions (create client/widget, MCP server form, per-key
Test+Save) stay in their card, and auto-save tabs get no footer.

## Migration rule

- **New UI = recipes + shared `cr-*` primitives + tokens.** Do not invent new
  standalone designs (like the old `login.html` with a GitHub palette) and do not
  wrap a whole page in one Lit app.
- Existing plain HTML + global SCSS (`header`, main `.tabs`, chat send-bar,
  `.chat-settings-*`) stays; migrate incrementally, file by file — not a big
  bang. Next Settings tabs after Connection / Harness / App: Widgets,
  then Chat & agents / Usage.
- Do not put a save footer inside a scrolling box. Do not override control
  height on `.settings-sections` or any other scroll container.
