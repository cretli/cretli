# Cretli on the phone — Android companion API

The phone companion is a floating bubble in the Cretli Android app (`mobile/`). From any app on
the phone it takes screenshots, records dictation and sends the result as a
todo to the matching Cretli project. This page describes the server side.

## Pairing and device tokens

A paired phone authenticates with a device bearer token
`cmp1.<deviceId>.<secret>`. The server stores only a SHA-256 of the secret
(`data/companion-devices.json`, mode 0600), so a leaked data file does not leak
tokens. Tokens do not expire; revoke them in **Settings → Connection →
Network → Cretli on your phone**.

1. A signed-in owner session calls `POST /api/companion/pairing-codes`. The code is
   single use, valid for 5 minutes, and kept only in memory as a hash (a server
   restart voids pending codes; at most 10 are pending).
2. The phone calls the public `POST /api/companion/pair` with `{ code, name }` and
   receives `{ token, device }` once. Pairing attempts are rate-limited per IP.

The Android app pairs itself: the native module asks the signed-in WebView
session for a code and exchanges it immediately, so no QR code or typing is
needed. The code shown in Settings is the manual fallback. Pairing codes are
never sent to an external QR service.

Device scopes are fixed: `capture:upload`, `todo:create`, `context:write`,
`status:read`. `lib/widget/widget-http.ts` confines a device token to the
paths in `lib/companion/companion-paths.js`; every other API, including pairing and
device management, answers 403.

## Device API

| Method | Path | Body / result |
| --- | --- | --- |
| GET | `/api/companion/me` | the device itself |
| GET | `/api/companion/workspaces` | `[{ id, label }]` a report may target |
| GET | `/api/companion/resolve?packageName=&url=&screen=` | `{ best, matches[] }`: projects whose triggers match the screen |
| POST | `/api/companion/reports` | `{ workspaceId?, text, title?, status?: idea\|ready, context?, idempotencyKey? }` → `{ todoId }` |
| POST | `/api/companion/reports/:todoId/attachments` | `{ base64, filename? }`, one image per request; at most 8192 px per side and 16 million pixels, 10 per todo |
| POST | `/api/companion/context` | `{ packageName?, url?, screen?, title?, workspaceId?, source? }` |
| GET | `/api/companion/status` | latest context and the device's last 20 reports with todo status |

A report becomes a todo in the workspace's todo home. Its body is the text
followed by the screen context (app package, URL, screen, window title). A
device may attach images only to todos it created itself; anything else
answers 404. Reports are limited to 30 per minute per device, and the server
keeps the last 1000 reports of each device as proof of ownership.

The whole JSON request is limited to 8 MiB (`server.js`). Base64 adds a third,
so one image may be at most about 6 MiB of binary data; send JPEG or WebP for
large screens. Errors answer with a `code`: `CONFLICT` (409, an
`idempotencyKey` reused with different content), `LIMIT` (422),
`image-too-large` (413), `rate-limited` (429).

`source` is one of `usage-stats`, `accessibility`, `app-hook`, `manual`. URLs
must be http(s) and lose any credentials. The context is held in memory and
keeps `since`, the time the same screen was first reported.

## Owner API

| Method | Path | |
| --- | --- | --- |
| POST | `/api/companion/pairing-codes` | `{ code, expiresAt, ttlMs }` |
| GET | `/api/companion/devices` | paired devices (no secrets) |
| DELETE | `/api/companion/devices/:id` | revoke |

These need an interactive owner session (no widget, MCP, agent, preview or
device token) and the usual CSRF header.

## Project triggers

Projects in the **Projects** panel carry `triggers` (see `docs/projects.md`):
Android packages, web page patterns and screens with a hint for the agent.
`lib/companion/companion-resolve.js` matches the phone context against them:
a package match beats a URL match, a longer URL pattern beats a shorter one,
and the longest matching screen pattern supplies the hint. The workspace is the
first project folder that belongs to exactly one registered workspace.

A report without `workspaceId` goes to the best match only when that match is
unambiguous: it has a workspace and no other match with the same score points
at a different workspace. A tie answers 409 `project-ambiguous`; no match, or a
best match whose folders are in no single workspace, answers 400
`workspace-required`. Both carry `matches[]` so the phone can ask the user, and
an explicit `workspaceId` always wins. `GET /api/companion/resolve` reports the
same: `best` is set only for an unambiguous winner, `reason` says why not.
When the chosen workspace has a matching project, the todo body names it
(`Project: … (matched by url …)`) and adds the screen hint.

URL patterns share one canonical form with page URLs: the host goes through the
URL parser (lower case, IDN to punycode, no trailing dot), a default port is
dropped, the path is percent-encoded and stays case-sensitive. Query, fragment,
userinfo and non-http schemes are refused, and URLs go through the registry's
secret scan. A pattern holds at most 8 `*`; matching is linear-time (no
RegExp backtracking). Screen names match case-insensitively; screen patterns
cannot contain `=>`, the separator of the editor's `pattern => note` lines.
