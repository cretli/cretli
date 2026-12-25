# Dialogs, forms and text

## Modal — `<cr-dialog>`

Standard for new UI modals/dialogs. Shadow DOM, tokens, close via backdrop +
Escape, `cr-dialog-close` event (`bubbles`, `composed`).

API: props `open` (reflected), `heading`, `variant` (reflected, default
`info`), `persistent` (reflected — blocks backdrop and Escape; use when the modal
is the whole screen, e.g. login), `closable` (close button, ignored when
`persistent`), `closeLabel`, `panel` (reflected; the element only provides the
overlay-panel skin and the host owns visibility, backdrop and keyboard);
slots `icon`, `subheading`, default (body), `actions`; methods
`show()` / `hide()`.

Standalone dialogs manage focus, Tab and Escape in opening order. Escape
dismisses an open select before the dialog. Use `no-backdrop-close` to allow
Escape but ignore backdrop clicks. Handle cancellation via `cr-dialog-close`
and avoid document-level keyboard handlers.

The default width fits confirmations. Use `size="form"` for standard forms and
`size="wide"` for tabbed editors. Reserve `--cr-dialog-max-width` for specialized
layouts such as file previews. Put buttons in `slot="actions"` outside the
scrolling body so they stay accessible above the keyboard.

For a legacy panel with a close action, use `<cr-dialog panel closable>`
with a direct `<h2 slot="title">` and `<button slot="close">`. The panel owner
wires the close handler and accessible name. Both slots share the regular
dialog heading layout.

Promise helpers on top of it: `crAlert`, `crConfirm`, `crPrompt` in
`app_front/lib/crDialogs.js` — use them instead of `window.alert/confirm/prompt`
(native dialogs ignore the theme, show the page origin and block the loop).
Button labels and messages passed to them come from `t('key')`.

The old utility `app_front/lib/modal.js` plus `.chat-settings-*` classes stay
for existing modals (`chat.js`, `App.js`, `filesPanel.js`, …). **New modals =
`cr-dialog`.** Incremental migration, not a big bang. For a side/bottom panel
use `cr-sheet` instead (see [components](components.md)).

## Forms

Use `cr-form-field` for new fields. Give a native label `slot="label"` and
`for` pointing to the control id. Keep the control in the default slot.
Use `slot="action"` for an optional switch next to the label. Provide feedback
through `slot="hint"` and `slot="error"` and connect their ids with
`aria-describedby`. Use `role="alert"` for errors that appear after validation.
Empty feedback elements collapse automatically. All field controls inherit
`--cr-dialog-field-size` from the dialog.

Use `cr-form-field` inside shadow roots too. For repeated rows, a slotted
`label` without `for` focuses its direct child field control. Set `aria-label`
on that control using the same translation. Native inputs still need `for` and `id`.

- Fields: `<cr-bar-input type="password|text" .value=? @input=>` (read
  `e.target.value` / `el.value`; native `input` is composed — it crosses
  shadow). When a value may be set by autofill before Lit syncs it, read it with
  `readBarInputLiveValue` (`components/ui/read-bar-input-live-value.js`).
- Submit: `<cr-bar-button variant="primary" @click=>` + `fetch` (the button is
  `type="button"`; do not use native form submit).
- Validation: guard clauses; state on the component property (Lit reactive);
  error message in `.message[data-tone="error"]`.
- Messages: `data-tone="error" | "success"`.
- Toggles: `cr-checkbox` for a value saved with the form, `cr-switch` for an
  immediate setting, `cr-radio`/`cr-segmented-control` for one-of-many.
- Layout of labels, hints and footers: [layouts](layouts.md).

## Text and i18n

- All user-facing text goes through `t('key')` from `app_front/i18n/index.js`.
  English lives in `app_front/i18n/en.js` (bundled), Polish in
  `app_front/i18n/pl.js` (a lazy `i18n-pl` chunk). Add the key to both.
  `{name}` placeholders interpolate: `t('errors.network', { detail })`.
- `initI18n()` / `setLang()` are async — await them before rendering. Components
  re-render on the `cr-lang-changed` window event.
- A missing key falls back to English and then to the key itself and logs once;
  treat that console warning as a bug.
- Never put Polish literals in components. Code comments are English.
