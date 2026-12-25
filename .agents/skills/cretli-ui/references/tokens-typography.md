# Tokens, typography and themes

## Tokens (`app_front/css/tokens.scss`)

Single source of truth: base palettes, radius, spacing, typography and motion
as `--cr-*` on `:root`, with dark/light appearance selectors. Registered theme
definitions add color deltas through `cr-theme-vars`; all UI colors use tokens.

- Dark palette: `--cr-bg #1e1e1e`, `--cr-surface #252526`, `--cr-border-strong
  #444`, `--cr-text #d4d4d4`, `--cr-text-muted #858585`, `--cr-accent #007acc`,
  `--cr-primary #094771` / `--cr-primary-hover #0d5a8f`, `--cr-error #f48771`,
  `--cr-success #4ec9b0`.
- Light appearance (`:root[data-theme="light"]`): `--cr-bg #f3f3f3`, `--cr-surface #e8e8e8`,
  `--cr-accent #006ab1`, `--cr-primary #006ab1`.
- Form-field skin (one look for `cr-bar-input`, `cr-bar-textarea`,
  `cr-bar-select`, `cr-searchable-select` and native controls in `.cr-form`):
  `--cr-field-bg`, `--cr-field-border`, `--cr-field-border-hover`,
  `--cr-field-focus-border`. Field components must use these, never
  `--cr-input-bg` / `--cr-border-control` (guarded by
  `tests/form-field-skin.test.js`).
- Radius: `--cr-radius-sm 4px` (controls, dropdowns, dialogs), `--cr-radius-md
  6px`, `--cr-radius-lg 8px` (cards). Overlay panels (`cr-dialog`,
  `.chat-settings-dialog`, `.chat-list-panel`) use `--cr-overlay-panel-*`
  (pane `--cr-surface` / `#252526`, so idle controls `#222222` stay distinct).
- Spacing: `--cr-space-1…6` (0.25/0.5/0.75/1/1.5/2rem). There is **no**
  `--cr-gap-*` family; use `--cr-space-1…6` for gaps.
- Typography: `--cr-font-ui`, `--cr-font-mono`; sizes use `--cr-font-size-*`.
  `--cr-text-*` means colour, never size.
- Motion: `--cr-transition 120ms ease`.
- `.panel-toolbar`, `.cr-form` and `cr-dialog` already match the sidebar.
  Use `.cr-uniform-controls` for other panels such as Settings. Single-line controls use `--cr-standard-control-height` including
  the segmented frame. Allow long button labels to wrap on narrow screens.
- Match the chat model trigger, adjacent actions, dropdown search and filters
  to the sidebar using `--cr-standard-control-height` (34px at a 16px root).
  Count the outer border when comparing controls. Reserve the compact 28px
  size for auxiliary actions. List options use `--cr-form-row-height` as a
  minimum (40px on mobile) so touch targets remain easy to select.
- Use `cr-bar-input type="search"` for search fields and `cr-icon-button`
  with `aria-pressed` for toggle filters. The components handle field styling,
  keyboard focus and the pressed state. Keep layout rules on the wrapper.
- Control density: `--cr-control-height` (default `1.75rem`).
  `--cr-toolbar-control-height` is an alias of it. Override only on a local
  host (login may use `3rem`). **Do not** set `--cr-control-height` or
  `--cr-toolbar-control-height` on a scrolling page container.

**Rule:** Lit components use `var(--cr-*)` in `static styles`, not hardcoded
hex. Light theme via `:host-context(body.theme-light)`. Tokens are imported in
`app.scss` (`@use './tokens'`); pre-auth pages (login) import them from a
dedicated SCSS entry (`app_front/login/login.scss`). Do not duplicate tokens as
hardcoded hex in new components. Check a token exists in `tokens.scss` before
using it; never invent one.

## Type scale, casing, px → rem

Two font-size layers exist in `tokens.scss`; full table and naming rules in
`docs/ui-font-size-tokens.md`.

- **New scale (Settings and new screens):** `--cr-font-size-xs 0.72rem`,
  `-sm 0.8rem`, `-md 0.85rem`, `-lg 1rem`, `-xl 1.125rem`.
  `cr-bar-input` / `cr-bar-select` / `cr-bar-textarea` are `0.8rem` = `sm` on
  desktop (default size). Under 768px `cr-bar-input`, `cr-bar-textarea` and
  native `.cr-form` fields are `16px` (avoids iOS focus zoom); the
  `cr-bar-select` trigger, a button, is `0.875rem`; `cr-checkbox` stays `sm` (not a text field). `cr-bar-button` is `0.82rem` — the one known off-scale
  primitive; do not snap it silently, a visual review is required.
- **Legacy layer (chat, sidebar, `cr-recipes.scss` only):**
  `--cr-font-size-legacy-<value>` aliases today's literal values
  (`--cr-font-size-legacy-072` = `0.72rem`). One token per distinct value —
  never collapse `0.8rem` and `0.82rem`. Use them only to refactor those screens
  with zero visual change; new UI must not use the legacy layer.
- **Casing:** sentence case for labels, buttons, tabs, menu items, field labels,
  hints and dialog actions (`Save changes`, `Workspace path`). Uppercase only
  for short (1–3 word) small section headings / eyebrow labels via
  `text-transform: uppercase`; never uppercase sentences or button labels.
- **px → rem:** convert with `px / 16` (`12px = 0.75rem`); a desktop rem is scaled by `--cr-ui-scale` (default `0.9`), so sizes in px do not follow the Interface size setting. New
  font sizes are rem (through the scale when possible). px is only for borders,
  hairlines, media queries and legacy exact-value aliases — keep those aliases
  in their authored unit (px stays px, em stays em).

## Themes

- `app_front/core/theme/theme.js`: `localStorage('cretli-theme')` =
  `system|<themeId>`; legacy `dark`/`light` migrate to `cretli-dark`/`cretli-light`.
  `body.theme-light` and `html[data-theme="light"]` indicate the light appearance,
  not a particular theme ID. `data-theme-id` identifies the definition.
  `cretli-theme-dark`/`cretli-theme-light` select the system appearance themes.
  Legacy key `cursor-remote-theme` is still read via `storageKeyAlias.js`.
  See `docs/ui-themes.md` for definitions, runtime events and the anti-FOUC cache.
- Definitions live in `app_front/core/theme/themes/` (`index.js` registers
  `cretli-dark` and `cretli-light` plus the bundled ones). A definition holds only
  colour deltas from the appearance base: `tokens`, optional `terminal` and
  `syntax` palettes, and `themeColor`. Test a UI change in at least one dark and
  one light theme.
- Standalone pages (pre-auth, no SPA): inline **anti-FOUC** script that reads
  `localStorage`, sets root appearance/theme ID and cached tokens before render,
  and toggles `body.theme-light` once the body exists.
- `<meta name="theme-color">`: `#1e1e1e` (dark) / `#f3f3f3` (light) — match
  `--cr-bg`, not GitHub `#0d1117`.
