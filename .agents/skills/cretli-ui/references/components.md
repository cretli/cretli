# Component catalogue

Shared `cr-*` Lit components. The tables at the bottom are **generated** from
the sources by `scripts/skill-ui-catalog.js`; after adding, renaming or
removing a component run `node scripts/skill-ui-catalog.js` (CI-style check:
`--check`). `tests/skills-ui-catalog.test.js` fails when a component is missing
from the catalogue, unregistered, or stale. Never hand-edit the generated block.

Columns: *Props* are the public reactive properties (a non-default attribute
name is in parentheses; "property only" means `attribute: false`, so set it with
`.name=`; otherwise the attribute is the lower-cased property name),
*Events* are the literal `new Event/CustomEvent('x')` and `_emit('x')` names in
the file, *Slots* the `<slot>` names, *Parts* the `part="…"` names.
Internal state (`state: true`, `_x`) is omitted.

## Conventions

- Each file: `import { LitElement, css, html } from 'lit'`, class `CrXxx`, then
  `if (!customElements.get('cr-xxx')) customElements.define('cr-xxx', CrXxx)` +
  `export { CrXxx }`.
- **Shadow DOM** by default; styles in `static styles` with `var(--cr-*)` and
  `:host-context(body.theme-light)`. Some render in light DOM
  (`createRenderRoot() { return this }`), so their styles are global:
  `cr-tabs`, `cr-dropdown-menu`, `cr-fs-picker`, `cr-todo-card`,
  `cr-todo-scope-request`, `cr-todo-row` and the pre-auth `LoginApp`.
- Reflect props when the attribute matters for CSS (`variant`, `disabled`, `open`).
- Inner controls expose `part="control"` (`cr-bar-button`, `cr-bar-input`,
  `cr-switch`, `cr-radio`, …) so padding/font can be styled from outside via
  `::part(control)`.
- Custom events are `cr-<what>-change` / `cr-dialog-close`-style names with
  `bubbles: true, composed: true`. Form-like controls (`cr-bar-select`,
  `cr-checkbox`, `cr-radio`) also fire a native `change`.
- **Primitives have no app-level deps** (api, chat, logger) so they stay reusable
  pre-auth. One existing exception: `cr-fs-picker` imports `core/api` to browse
  the server file system, although the barrel loads it; do not use it on a
  pre-auth page and do not add further exceptions.
- Barrel: `app_front/components/ui/index.js` (side-effect import of the `cr-*`
  primitives). New screens and entries import the barrel.
- **Registration:** a new primitive is imported by the barrel. The only files
  allowed outside it are the entries in `REGISTRATION_EXCEPTIONS` in
  `scripts/skill-ui-catalog.js` (todo-domain elements and `cr-storage-donut`,
  imported directly by their consumers). Add a component to the barrel or to
  that map, then regenerate; the test fails on anything in between.
- `cr-card.js` defines no tag either: it exports CSS fragments (see below).
- `cr-disclosure.js` and `cr-choice-control.styles.js` define no tag: the barrel
  imports `installDisclosureStyles` from the first; the second is shared styling
  for `cr-checkbox`/`cr-radio`. `emojiCatalog.js`,
  `read-bar-input-live-value.js` and `todoIntegrationEvidence.js` are helpers.

## Cards, badges and alerts

- In Lit shadow roots import the CSS fragments from `components/ui/cr-card.js`.
  Apply `cardSurface` inside the existing article, section or details selector.
  Set padding locally. Use `cardBody` for the vertical stack and include
  `cardContentStyles` once for `.head`, `.title` and `.actions` in a card component.
  Keep native disclosure semantics and avoid nested borders around widget bodies.
- Use `<cr-badge tone="info">` for short labels. Tones are `neutral` (default),
  `info`, `status`, `plan`, `success`, `warn` and `error`. Add `pill` for counts
  and rounded labels. Use `outlined` for neutral metadata and `mono` for identifiers.
- Use `<cr-alert tone="error" role="alert">` for urgent failures. Use
  `role="status"` for routine feedback. Tones are `warn` (default), `info`,
  `success` and `error`. In light DOM the existing `.cr-alert` recipe uses
  `data-tone`. Keep status text visible and avoid decorative side stripes.

## Icons

MDI icons are `<span class="mdi mdi-<name>">` in the **light DOM**: the global
`.mdi` from the generated subset does not pierce Shadow DOM. Components take the
icon through `<slot>` and style `::slotted(.mdi)`. The icon font is a subset
built by `scripts/build-mdi-subset.mjs` (run by `BuildMdiSubsetPlugin` on every
front build): it scans sources for literal `mdi-<name>`, so a class assembled at
runtime must be listed in `DYNAMIC_ICONS` there. Pre-auth pages inline an SVG
instead (see [pre-auth](pre-auth.md)).

## Which component for what

- Text/number/password field `cr-bar-input`, multi-line `cr-bar-textarea`, choice
  `cr-bar-select` (short list) or `cr-searchable-select` (long, filterable list,
  favourites), buttons `cr-bar-button` (`variant` `primary`|`danger`) and
  `cr-icon-button`.
- Booleans: `cr-checkbox` (a field in a form), `cr-switch` (applies immediately,
  `role="switch"`), exclusive options `cr-radio` (group by `name`) or
  `cr-segmented-control` (compact, slotted native `<button value>`; see
  `docs/ui-segmented-control.md`) or `cr-tabs` (tablist over light-DOM buttons,
  `variant="segmented"` wraps a segmented control).
- Overlays: `cr-dialog` (modal, see [dialogs-forms](dialogs-forms.md)), `cr-sheet`
  (bottom sheet at ≤768px, right slide-over above; slots `header-actions`, `top`,
  default, `footer`; event `cr-sheet-close`), `cr-dropdown-menu` (`items` array
  with `value`, `label`, `icon`, `leading`, `count`, `kind`, `checked`, `disabled`;
  `role-type` `menu` or `listbox`; events `cr-menu-select|open|close|toggle`).
- Disclosure: `<details class="cr-disclosure">` (add `cr-disclosure--compact`
  inside a row; wrap multi-part summary content in one element, the summary is a
  flex row) or `cr-collapsible` for a bordered section (slots `heading`, `meta`,
  body; event `cr-collapsible-toggle`). A bare `<details>` fails
  `tests/disclosure-skin.test.js`.
- Feedback: `cr-skeleton` (pending content; the parent owns `aria-busy` and the
  translated status; `variant="card"` or `lines="1"`), `cr-meter` (0–100 value,
  `role="meter"`, `warn-at`/`error-at`, `inverse` when higher is better),
  `cr-countdown-bar`, `cr-scope-badge`.
- Pickers: `cr-fs-picker`, `cr-emoji-picker`, `cr-swipe-picker`.

## Domain boundary

`cr-todo-card`, `cr-todo-review-*`, `cr-todo-scope-request` (todo state) and
everything under `components/chat/` and `components/todo/` (`cr-sdk-block`,
`cr-sdk-mode-bar`, `cr-voice-panel`, `cr-manual-queue-bar`, …) depend on
application state. **Do not put domain components in the UI barrel** and never
import them from a pre-auth entry. A domain component composes the primitives,
not the other way round.

<!-- ui-catalog:start (generated by scripts/skill-ui-catalog.js; do not edit) -->

### In the barrel (`components/ui/index.js`)

| Tag | File | Props | Events | Slots | Parts |
| --- | --- | --- | --- | --- | --- |
| `cr-alert` | `app_front/components/ui/cr-alert.js` | — | — | `(default)` | — |
| `cr-badge` | `app_front/components/ui/cr-badge.js` | — | — | `(default)` | — |
| `cr-bar-button` | `app_front/components/ui/cr-bar-button.js` | `variant`, `disabled`, ariaLabel (`aria-label`), `title` | — | `(default)` | `control` |
| `cr-bar-input` | `app_front/components/ui/cr-bar-input.js` | `value`, `placeholder`, ariaLabel (`aria-label`), `disabled`, `readOnly`, `maxLength`, `type`, `min`, `max`, `step`, `autocomplete` | `blur` | — | `control` |
| `cr-bar-select` | `app_front/components/ui/cr-bar-select.js` | `value`, `size`, `disabled`, `placeholder`, ariaLabel (`aria-label`), `options` | `change`, `cr-change` | — | `control` |
| `cr-bar-textarea` | `app_front/components/ui/cr-bar-textarea.js` | `value`, `placeholder`, ariaLabel (`aria-label`), `disabled`, `readOnly`, `rows`, `autoGrow` | `blur` | — | `control` |
| `cr-checkbox` | `app_front/components/ui/cr-checkbox.js` | `checked`, `disabled`, ariaLabel (`aria-label`) | `change`, `cr-change` | `(default)` | `control` |
| `cr-collapsible` | `app_front/components/ui/cr-collapsible.js` | `open` | `cr-collapsible-toggle` | `(default)`, `heading`, `meta` | `header` |
| `cr-countdown-bar` | `app_front/components/ui/cr-countdown-bar.js` | durationMs (`duration-ms`), startedAt (`started-at`), `label`, secondsTemplate (`seconds-template`), `summary`, actionLabel (`action-label`), secondaryLabel (`secondary-label`), `held`, `size`, `tone` | `cr-action`, `cr-secondary-action` | — | `action`, `secondary-action` |
| `cr-dialog` | `app_front/components/ui/cr-dialog.js` | `panel`, `open`, `heading`, `variant`, noBackdropClose (`no-backdrop-close`), `persistent`, `closable`, `closeLabel` | `cr-dialog-close` | `(default)`, `actions`, `close`, `icon`, `subheading`, `title` | — |
| `cr-dropdown-menu` | `app_front/components/ui/cr-dropdown-menu.js` | `items` (property only), `value`, roleType (`role-type`), ariaLabel (`aria-label`), emptyText (`empty-text`), showCheck (`show-check`), closeOnSelect (`close-on-select`), `placement`, minWidthPx (`min-width-px`), maxHeightPx (`max-height-px`), matchTriggerWidth (`match-trigger-width`), triggerKeyboardNavigation (`trigger-keyboard-navigation`), focusSelectedOnOpen (`focus-selected-on-open`), hapticOnSelect (`haptic-on-select`), `density` | `cr-menu-close`, `cr-menu-open`, `cr-menu-select`, `cr-menu-toggle` | — | — |
| `cr-emoji-picker` | `app_front/components/ui/cr-emoji-picker.js` | `value` | `cr-change` | — | — |
| `cr-form-field` | `app_front/components/ui/cr-form-field.js` | — | — | `(default)`, `action`, `error`, `hint`, `label` | — |
| `cr-fs-picker` | `app_front/components/ui/cr-fs-picker.js` | `mode`, `previewFiles` (property only), `heading`, `accept`, `startPath`, `includeHidden`, `open` | — | — | — |
| `cr-icon-button` | `app_front/components/ui/cr-icon-button.js` | `variant`, `disabled`, pressed (`aria-pressed`), ariaLabel (`aria-label`), `title` | — | `(default)` | `control` |
| `cr-meter` | `app_front/components/ui/cr-meter.js` | `value`, `tone`, warnAt (`warn-at`), errorAt (`error-at`), `inverse`, `label`, `size` | — | — | — |
| `cr-radio` | `app_front/components/ui/cr-radio.js` | `checked`, `disabled`, `name`, `value`, ariaLabel (`aria-label`) | `change`, `cr-change` | `(default)` | `control` |
| `cr-scope-badge` | `app_front/components/ui/cr-scope-badge.js` | `scope`, `label`, `name`, emptyLabel (`empty-label`) | — | — | — |
| `cr-searchable-select` | `app_front/components/ui/cr-searchable-select.js` | `value`, `size`, `disabled`, `placeholder`, ariaLabel (`aria-label`), `options`, searchPlaceholder (`search-placeholder`), emptyLabel (`empty-label`), searchThreshold (`search-threshold`), searchWords (`search-words`), displayLabel (`display-label`), displayDescription (`display-description`), `displayIconSrc`, `displayEffortBars`, `displayEffortMax`, `displayEffortTitle`, displayTitle (`display-title`), favoritesEnabled (`favorites-enabled`), `addFavoriteLabel`, `removeFavoriteLabel`, `favoritesFilterEnabled`, `favoritesOnly`, `allOptionsLabel`, `favoriteOptionsLabel`, `emptyFavoritesLabel`, `availableFilterEnabled`, `availableOnly`, `availableOptionsLabel`, panelMinWidth (`panel-min-width`), `worktreeFilterEnabled`, `worktreeFilter`, `worktreeOptionsLabel`, `plainOptionsLabel`, `clearable`, `clearLabel` | `cr-change`, `cr-clear`, `cr-favorite-toggle`, `cr-open` | `end`, `start` | `control` |
| `cr-segmented-control` | `app_front/components/ui/cr-segmented-control.js` | `value`, `scrollable` | `cr-segmented-change` | `(default)` | `control`, `thumb` |
| `cr-sheet` | `app_front/components/ui/cr-sheet.js` | `open`, `heading`, closeLabel (`close-label`), `expanded` | `cr-sheet-close` | `(default)`, `footer`, `header-actions`, `top` | — |
| `cr-skeleton` | `app_front/components/ui/cr-skeleton.js` | `lines`, `variant` | — | — | — |
| `cr-swipe-picker` | `app_front/components/ui/cr-swipe-picker.js` | `items` (property only), `value`, `label`, iconOnly (`icon-only`) | `cr-change`, `cr-vstep`, `cr-vstep-end` | `(default)` | — |
| `cr-switch` | `app_front/components/ui/cr-switch.js` | `checked`, `disabled` | `cr-change` | `(default)` | `control` |
| `cr-tabs` | `app_front/components/ui/cr-tabs.js` | `transient`, storageKey (`storage-key`), workspaceKey (`workspace-key`), `variant`, `scrollable` | `cr-tabs-change` | — | — |

### Registration exceptions (not in the barrel)

| Tag | File | Props | Events | Slots | Parts |
| --- | --- | --- | --- | --- | --- |
| `cr-storage-donut` | `app_front/components/ui/cr-storage-donut.js` | `label`, `subtitle`, `hint`, `value`, `total`, `tone`, `actionLabel`, `actionDisabled` | `cr-clear` | — | — |
| `cr-todo-card` | `app_front/components/ui/cr-todo-card.js` | `item`, `hasChildren`, `progress` (property only), `copyMenuOpen`, `bodyPreview`, `newChatHarness`, `activeTab`, `recoveryState`, `statusIcon`, `sourceTodo`, `followUps`, `planInherited` | `todo-assignee-change`, `todo-body-save`, `todo-copy`, `todo-delete`, `todo-integration`, `todo-open-chat`, `todo-open-git`, `todo-open-step`, `todo-plan-approve`, `todo-recover`, `todo-refine-start`, `todo-release-unknown`, `todo-retry-blocked`, `todo-review-start`, `todo-runmode-change`, `todo-start-agent`, `todo-status-change`, `todo-title-save` | — | — |
| `cr-todo-review-badge` | `app_front/components/ui/cr-todo-review-badge.js` | `item`, `hasChildren`, `compact`, `detail`, iconOnly (`icon-only`) | `todo-review-accepted`, `todo-review-open-report` | `(default)` | — |
| `cr-todo-review-findings` | `app_front/components/ui/cr-todo-review-findings.js` | `todoId` | — | — | — |
| `cr-todo-scope-request` | `app_front/components/ui/cr-todo-scope-request.js` | `todoId`, `revision`, `request` (property only) | `todo-scope-request` | — | — |

- `cr-storage-donut.js`: Imported by app/appShell/browserStorageTools.js; not a pre-auth primitive.
- `cr-todo-card.js`: Todo domain; imported by features/todo/views/todoPanel.js. Pulls in the review badge, findings and scope request.
- `cr-todo-review-badge.js`: Todo domain; imported by the todo panel, the todo preview sheet, cr-todo-card and the chat todo widget.
- `cr-todo-review-findings.js`: Todo domain; imported only by cr-todo-card.js.
- `cr-todo-scope-request.js`: Todo domain; imported only by cr-todo-card.js.

### Domain components (`components/chat/`, `components/todo/`; never in the barrel)

| Tag | File | Props | Events | Slots | Parts |
| --- | --- | --- | --- | --- | --- |
| `cr-chat-diag` | `app_front/components/chat/cr-chat-diag.js` | `enabled`, `data` | — | — | — |
| `cr-chat-outbox-bar` | `app_front/components/chat/cr-chat-outbox-bar.js` | chatId (`chat-id`), `cards`, `saving` (property only), `isRecipientIdle` (property only) | `cr-chat-outbox-edit` | — | — |
| `cr-manual-queue-bar` | `app_front/components/chat/cr-manual-queue-bar.js` | chatId (`chat-id`) | `cr-manual-queue-edit`, `cr-manual-queue-send` | — | — |
| `cr-sdk-block` | `app_front/components/chat/cr-sdk-block.js` | `variant`, `label`, labelHref (`label-href`), sourceTitle (`source-title`), sourceHref (`source-href`), `name`, `dictated`, `paths`, `open`, copyText (`copy-text`), createdAt (`created-at`), `queued`, `steerable`, `steerReady` (property only), `held`, `queueCanMoveUp` (property only), `queueCanMoveDown` (property only), `running`, `speakable`, `forkable`, `passable`, `replyable`, passDisabled (`pass-disabled`), passHint (`pass-hint`), historySeq (`history-seq`), chatId (`chat-id`), refCopyable (`ref-copyable`), refCopyDisabled (`ref-copy-disabled`), refCopyHint (`ref-copy-hint`) | `cr-sdk-block-edit-queued`, `cr-sdk-block-force-send`, `cr-sdk-block-fork`, `cr-sdk-block-hold`, `cr-sdk-block-move`, `cr-sdk-block-pass`, `cr-sdk-block-remove`, `cr-sdk-block-reply`, `cr-sdk-block-speak`, `cr-sdk-block-steer` | `(default)` | — |
| `cr-sdk-mode-bar` | `app_front/components/chat/cr-sdk-mode-bar.js` | `mode`, showBuild (`show-build`), showStatus (`show-status`), statusLabel (`status-label`), statusTone (`status-tone`), `harness`, `model`, `models` (property only), `pickerOptions` (property only), `pickerHarnessLabels` (property only), `pickerHarness`, `pickerAccount`, `pickerLabels` (property only), contextPercent (`context-percent`), contextLevel (`context-level`), contextLabel (`context-label`), contextEstimated (`context-estimated`), contextVisible (`context-visible`), `pickerStep` (property only), `pendingHarness` (property only), `enabledHarnesses` (property only) | `cr-context-details-open`, `cr-sdk-build-plan`, `cr-sdk-build-plan-new-agent`, `cr-sdk-favorite-toggle`, `cr-sdk-harness-cancel`, `cr-sdk-harness-commit`, `cr-sdk-harness-intent`, `cr-sdk-mode-change`, `cr-sdk-model-change`, `cr-sdk-picker-open` | — | — |
| `cr-sdk-retry` | `app_front/components/chat/cr-sdk-retry.js` | retryAt (`retry-at`), `attempt`, maxAttempts (`max-attempts`) | — | — | — |
| `cr-voice-panel` | `app_front/components/chat/cr-voice-panel.js` | `open`, `status`, `micMuted`, `totalUsd`, `errorText`, `noticeText`, `log`, `provider`, `openAiReady`, `geminiReady`, `micLabel`, `micDeviceId`, `micInputs`, `speakerDeviceId`, `speakerOutputs`, `agentRunStatus`, `commandsOpen`, `testingOutput`, `sessionId`, `sessionCopied` | `cr-voice-panel-close` | — | — |
| `cr-todo-row` | `app_front/components/todo/cr-todo-row.js` | — | — | — | — |

<!-- ui-catalog:end -->
