# Web project profiles

A project module with the `web` capability may declare a `web` profile in its
module manifest. The Projects editor exposes the same fields. The profile links
existing workspace Apps; it does not start a second server runtime.

```json
{
  "id": "shop",
  "name": "Shop frontend",
  "repoFolder": "/absolute/project/repository",
  "relativePath": "apps/shop",
  "capabilities": ["web"],
  "runProfiles": [],
  "web": {
    "frontendAppId": "shop-dev",
    "apiAppId": "shared-api",
    "serviceAppIds": ["search"],
    "route": "/cart",
    "tasks": {
      "build": "Shop: build",
      "lint": "Shop: lint",
      "test": "Shop: test",
      "dev": "Shop: dev",
      "e2e": "Shop: e2e"
    }
  }
}
```

Register each app ID in `.cretli/apps.json` in `repoFolder`. The frontend app
must declare an `http` port. An API can declare an `api` port. App `start.cwd`
sets the process directory and can point to the module's `relativePath`.
Port `healthPath` supplies readiness; without one, listening is the readiness
signal. A running app without ports is ready (for example, a worker). API and
optional services must be ready before the frontend is started; Browser opens
only after all apps are ready.

The five task labels refer to `.vscode/tasks.json` in the selected repository
folder. When `web.tasks.dev` is set, the frontend App must use exactly the same
`start.taskLabel`; a mismatch rejects preview acquisition before starting any
app. For the example above, register `shop-dev` with
`"start": { "taskLabel": "Shop: dev" }`. The Apps task launcher executes that
label once and keeps the run identity used for reuse and cleanup. The dev button
uses this same preview entrypoint, so it never launches a second Tasks server.
A frontend with a command-based App start may omit `web.tasks.dev` and still use
the preview button. Build, lint, test and e2e run through the Tasks panel in the
current workspace scope. The `e2e` task runs the project's own runner (for
example, its Playwright configuration).

The Projects panel opens a chosen route in the existing Browser panel. Its
desktop/phone viewport toggle, DOM, console and network inspection, screenshot
and performance tools use the same Browser session and its existing URL consent
rules. Agents can use `browser_open`, `browser_input` resize, `browser_dom`,
`browser_console`, `browser_network`, `browser_screenshot`, and
`browser_trc_start`/`browser_trc_status`/`browser_trc_sum` on that session.
LAN exposure is separate and still uses `port_expose` consent.

Frontend wiring lives in `app_front/features/projects/services/webProjectActions.js`
and the two `views/webProject*.js` templates. The Browser feature exposes its
preview entry through `app_front/features/browser/index.js`; tab closure and
lease release live in `browser/services/`. The parent panels keep only their
composition and lifecycle hooks, within the frontend size ratchet.

`POST /api/projects/:id/modules/:moduleId/web/previews` acquires a preview
lease and returns the local URL. `GET /api/web/previews/:leaseId` reports
readiness per app; `DELETE` releases the lease. A lease belongs to the login
session that created it. Concurrent previews reuse the same Apps run. Closing
a Browser tab releases only its lease; closing a Browser session releases only
that session's leases. Preview transactions (including rollback) are serialized
per repository folder, and every live lease protects all of its app references.
The last reference stops only a frontend run that this preview service started
and still owns. Apps compares the expected run ID with its live mapping before
stopping; stale status snapshots cannot discard ownership or stop a replacement.
API IDs declared by any project module in that repository, and Apps ports with
role `api` (including APIs used by Android), are protected without an open Web
preview. Shared API and optional services
remain running so Android clients and other modules are unaffected. A port
owned by another process is reported as `port-in-use`; it is never taken over.

Leases expire after five minutes without a status heartbeat. Browser renews its
bound leases every 30 seconds; the server also verifies that the owner session
and bound Browser session/tab still exist. A server sweep runs at most every
30 seconds while resources need cleanup. Reload, logout, session expiry, agent
tab closure and external session release therefore have bounded cleanup even
without a client DELETE. Shutdown disposes the sweep timer. Shared API and
preexisting Apps runs are never stopped by lease expiry.

Projects waits up to two minutes for readiness. A timeout reports that startup
is still pending and keeps a retryable lease; retry before expiry reuses that
lease and Apps run. An abandoned pending lease expires normally. An explicit
release cancels it, while a failed app or Browser navigation releases it
immediately. A retry after expiry acquires a new lease. Readiness polling and
Browser heartbeats renew only the owning human session's lease.

The integration fixture is `tests/web-preview-routes.test.js`. It starts only
its own temporary HTTP processes and checks two frontend modules, a shared API
used by an Android route, parallel reuse, failure, port conflict, session
isolation and final release through the HTTP routes.

Focused lifecycle regressions live in `tests/web-preview-lifecycle.test.js`;
`tests/web-preview-panel.test.js` covers tab failures and session isolation, and
`tests/web-project-actions.test.js` exercises production Projects actions with
a controlled clock. The routes fixture also installs the real auth, CSRF and
widget API middleware.
