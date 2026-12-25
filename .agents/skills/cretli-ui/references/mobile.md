# Mobile and touch

Facts that exist in the code today; check the source before adding to this list.

- Viewport: `public/index.html` uses `width=device-width, initial-scale=1,
  viewport-fit=cover`; code that touches screen edges uses
  `env(safe-area-inset-*)` (see `css/features/chat/_send-bar-extra.scss`,
  `css/features/car/_car-view.scss`).
- Breakpoint: the layout switches at `max-width: 768px` (`cr-recipes.scss`,
  `cr-sheet`). Under 768px text-like fields (`cr-bar-input`,
  `cr-bar-textarea`, native `.cr-form` fields) use `16px` to avoid iOS focus
  zoom; the `cr-bar-select` trigger (a button) uses `0.875rem`.
- Detect touch with `isMobileLikeClient()` / `isStandalonePwa()` in
  `app_front/lib/mobileClient.js` (`(hover: none) and (pointer: coarse)`,
  standalone display mode), or `@media (pointer: coarse)` in CSS — not by user
  agent.
- Overlays: `cr-sheet` is a bottom sheet with swipe-to-dismiss on mobile and a
  right slide-over on desktop; prefer it over `cr-dialog` for long content.
  `cr-swipe-picker` (`touch-action: none`) and `cr-segmented-control`
  (`touch-action: pan-y`) support pointer dragging.
- Haptics: `haptic()` from `app_front/lib/haptics.js`; storage key
  `cretli-haptics`, disabled by `prefers-reduced-motion`. Components such as
  `cr-segmented-control` and `cr-dropdown-menu` (`haptic-on-select`) use it.
- Tabs stay compact underline tabs (`.cr-tab`), not 44px chips; control height
  follows `--cr-control-height`.
- A scroll container must not swallow touch scroll: keep the footer outside it
  (`.cr-page-footer`) and never override control height there
  ([layouts](layouts.md)).
- Android/Companion strings for share, microphone and file access live in
  `app_front/i18n/mobileMedia.js` (English and Polish blocks); add new
  Android-bridge messages there, not inline.
