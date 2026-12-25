# Pre-auth entry pattern (e.g. login)

Pages required before auth do **not** load the full SPA (`App.js`, xterm,
chat). Pattern:

- Separate **webpack entry** in `app_front/webpack.common.js` (`entry.login:
  './login/LoginApp.js'`), shared by `webpack.dev.js` and `webpack.prod.js`
  (both must emit the same names; output goes to `public/dist/app/`, public path
  `/dist/app/`). The `vendorLogin` cache group in the same file gives it its
  **own** `vendor-login.bundle.js` (Lit + UI primitives only) — it must not share
  `vendor.bundle.js` with the SPA, which carries xterm, markdown-it and the icon
  font. `embed-widget` is a third entry with no vendor chunk. Pre-auth pages
  also skip `vendor.css`; inline an SVG (see `SHIELD_KEY_ICON` in
  `LoginApp.js`) instead of pulling in the icon font for a couple of icons.
- Entry imports: individual primitives from `components/ui/` (the full barrel pulls in application services), `theme.js`, `i18n/index.js`,
  its own SCSS with `@use '../css/tokens'` (tokens on the page). Never import a
  domain component (`components/chat`, `components/todo`, the exceptions in
  [components](components.md)) or app state.
- The page component uses **light DOM** (`createRenderRoot() { return this }`)
  so global tokens from the entry CSS work.
- The static shell `public/login.html` loads `/dist/app/login.css`,
  `vendor-login.bundle.js` and `login.bundle.js` and carries the inline
  **anti-FOUC** theme script (see [tokens-typography](tokens-typography.md)).
  Keep its `theme-color` meta at the `--cr-bg` values.
- Server: `lib/auth.js` `requireAuth` gates the SPA shells and the API; the
  `/dist/app/*` static assets are public. `PUBLIC_API_PATHS` in `lib/auth.js` is
  the whitelist; `/api/login`, `/api/logout`, `/api/setup` and
  `/api/auth-status` serve the login UI. The rest skip the session check for
  different reasons: `/api/health` is fully open (no verification);
  `/api/decisions/resolve-by-token` takes a single-use signed token;
  `/api/companion/pair` takes a single-use pairing code; the agent callbacks
  (`…-from-agent`, `/api/integrate-batch/next`) use `verifyAgentCallback`, which
  trusts loopback and, for other addresses, requires `AGENT_CALLBACK_TOKEN` (or,
  if none is set, a server not exposed on LAN). A new pre-auth endpoint must be added there on purpose
  and reviewed as a security change.
- `public/sw.js`: add the page bundle and CSS to `SHELL_ASSETS` (offline PWA);
  today it lists `/login.html`, `login.css`, `vendor-login.bundle.js` and
  `login.bundle.js`.
- i18n: the entry calls `initI18n()` itself; `pl.js` is a lazy chunk
  (`i18n-pl.bundle.js`, also in `SHELL_ASSETS`).
