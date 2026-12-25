---
name: cretli-ui
description: Cretli design system. Tokens, Lit components (cr-*), layout recipes, modal/form/icon patterns, theme and the pre-auth entry. Read before creating or changing UI in app_front/ or public/.
---

# Cretli — design system UI/UX

One design system based on **Lit** and shared `--cr-*` **tokens**. It applies
when creating or changing UI in `app_front/` and `public/`. Read the reference
that matches the task; the rules below always apply.

## Hard rules

- **Colours:** only `var(--cr-*)` tokens, never hardcoded hex in new components.
  Verify a token exists in `app_front/css/tokens.scss` before using it. Light
  theme through `:host-context(body.theme-light)`.
- **Text:** every user-facing string goes through `t('key')` with the key in both
  `app_front/i18n/en.js` and `pl.js`. Comments are English.
- **Components:** new UI = recipes + shared `cr-*` primitives + tokens. Do not
  invent standalone designs and do not wrap a whole page in one Lit app.
  Migrate legacy HTML incrementally, file by file.
- **Modals:** new modals are `cr-dialog`; `app_front/lib/modal.js` and `.chat-settings-*`
  stay only for existing ones. Use `crAlert`/`crConfirm`/`crPrompt`, never
  `window.alert/confirm/prompt`.
- **Expandable sections:** never a bare `<details>` (raw browser arrow) and never
  a text arrow such as `▸` or `▾`. Use `<details class="cr-disclosure">`
  (`cr-disclosure--compact` inside a row) or `cr-collapsible` for a bordered
  section; in a shadow root add `disclosureStyles` to `static styles`. Row
  actions go into one `cr-dropdown-menu`, not a row of buttons. Enforced by
  `tests/disclosure-skin.test.js`.
- **Icons:** `<span class="mdi mdi-<name>">` in the light DOM, passed to
  components through `<slot>`.
- **Barrel:** `app_front/components/ui/index.js` holds the shared primitives.
  Never put domain components (chat, todo) in it. A new primitive is imported
  there or listed in the registration exceptions of the catalogue generator.
- **Scroll containers:** a save footer is a sibling of the scroll box, never
  inside it; do not override `--cr-control-height` or
  `--cr-toolbar-control-height` on a scroll container.
- **Fields:** use `--cr-field-*` tokens, not `--cr-input-bg` /
  `--cr-border-control` (`tests/form-field-skin.test.js`). Sizes use
  `--cr-font-size-*`; `--cr-text-*` is colour, not size; spacing is
  `--cr-space-1…6` (no `--cr-gap-*`).
- **Casing:** sentence case for labels, buttons, tabs and menu items; uppercase
  only for short section headings.
- **Pre-auth pages** do not load the SPA: own webpack entry and vendor chunk,
  light DOM, inline SVG instead of the icon font.

## References

- [references/components.md](references/components.md) — the generated catalogue
  of every `cr-*` component (props, events, slots, parts), registration
  exceptions, conventions, cards, badges and alerts, icons, domain boundary.
  Regenerate with
  `node scripts/skill-ui-catalog.js` after any component change.
- [references/tokens-typography.md](references/tokens-typography.md) — palette,
  radius, spacing, control density, type scale, casing, px → rem, themes.
- [references/layouts.md](references/layouts.md) — `cr-recipes.scss` classes,
  Settings footers, migration rule.
- [references/dialogs-forms.md](references/dialogs-forms.md) — `cr-dialog`,
  dialog helpers, form patterns, i18n.
- [references/mobile.md](references/mobile.md) — viewport, breakpoint, touch,
  sheets, haptics.
- [references/chat-widgets.md](references/chat-widgets.md) — chat widget cards
  and their UI boundary.
- [references/pre-auth.md](references/pre-auth.md) — login-style entries,
  webpack chunks, public routes, service worker shell.

Do not duplicate token tables or component props elsewhere; link here.
Stale-looking references are bugs: fix them, run
`node --import ./tests/helpers/isolated-data-dir.js --test tests/skills-ui-catalog.test.js`.
