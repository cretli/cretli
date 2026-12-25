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

## Android bridge features

The panel talks to a native app over `cretliMobileTransport` (protocol 1). The
reply to `activate` may list `features`, the command groups the app implements:
`configure`, `reconnect`, `openExternal`, `companion` (pair, status, forget),
`companionBubble`, `notifications`, `share`, `media`, `clipboard`, `chromeScan`,
`usbAdb` and `adminPhone`. The panel starts only the matching automatic
initializers and hides the listed entry points it covers. Without
`notifications`, the push toggle follows the web push support of the WebView and
in-app sounds and vibration stay on. An app that sends no
`features` keeps every command available, as before. A reply with
`unauthenticated` or `incompatible` switches the bridge off; the next command or
resume activates it again. Any other error, including `unsupported`, fails only
that command. A command whose group is missing from
the list is never sent: it fails with `unsupported`, also when it was queued
before the activation that brought the list. An app answers `unreachable` when it could not check the session
(network error or timeout), which is not a sign-out.

Without `media` the panel also hides the microphone, voice mode and "take
photo". File inputs still work when the app shows its own file picker.

An app that hosts the panel without the bubble pairs itself through
`companionPair`: the signed-in panel creates the code, the native side redeems it
and keeps the token encrypted with Android Keystore. The token is never part of
a bridge reply.

### Crejt Cretli app (`com.crejt.cretli`)

It lists `configure`, `reconnect`, `openExternal`, `companion`,
`companionBubble`, `notifications`, `media`, `clipboard` and `share`.

- `companionBubble` starts the floating bubble. Without the "display over other
  apps" permission the app opens that system setting and answers
  `overlay-permission`.
- The bubble opens a draft with a description, up to 10 annotated screenshots
  (one system screen-capture consent each) and dictation. A draft belongs to one
  server, pairing and project; changing any of them shows that target's draft and
  moves nothing. Until a project is chosen, typing, screenshots and dictation are
  disabled; after that there is no way back to no project, and the last project
  is remembered per server and pairing. A non-empty draft without a project from
  an earlier version stays readable and can be deleted.
  A protected screen gives no picture.
- A report is always created with status `idea`. It waits in a queue on the phone
  that resumes after a restart and when the network returns, with one
  `idempotencyKey` per report and one `attachmentKey` per picture. Queueing takes
  the draft over, so later input starts a new draft. If preparing the report
  fails, the draft returns to the editor, unless a newer one was started: then it
  is kept unchanged, listed with the queue and tried again. The server and pairing are
  checked before every request; a report is sent only while its server is the
  current one and only with the pairing it was written under. For another server
  or pairing the app shows only the date and lets the user delete it. While the
  phone has no network, attempts never use up the retry limit. A request that
  fails over a network (timeout, broken connection, unreachable server, 429, 5xx,
  409 `CONFLICT` on an attachment) does; at the limit the item is held, with its
  keys and files, until the user retries it. Refusals (401, 403, 404, 413,
  422, `upload-key-conflict`, a conflicting report, an unknown project) hold the
  item with its files until the user retries or removes it. Against a server
  without `attachment-key` a picture whose upload result is unknown is not
  repeated automatically.

- A file input or a microphone request is honoured only after `mediaPrepare`
  from the signed-in main frame, for 10 seconds and once. The page gets private
  copies of picked files (at most 8 files and 16 MB together). An image input
  with `capture` opens the system camera; the app declares no camera permission
  and refuses video capture through `getUserMedia`.
- `SEND` and `SEND_MULTIPLE` ask for the server, copy only other apps' readable
  `content:` URIs (same limits) and wait for the signed-in panel to confirm a
  chat. The share goes to the session signed in when it was accepted; if that
  one has expired, it waits for the next sign-in, or goes to the one other
  session confirmed while the first check was still open, if it is still the
  current one. Nothing is handed out before
  the server has answered for that session, and if that check fails only the
  same session can still take the share. Signing out, another sign-in, another
  server or a new document that had already received it discards it, with a
  message for a sign-in change. Extras of the wrong type are refused. An app
  that stops sending data is given up after 30 seconds, and one that ignores
  cancellation can hold at most two background calls (counted per providing app,
  not per authority).
- Notifications are posted locally while the panel is open. Each ID is posted at
  most once, and a tap opens its chat on the server that posted it.

## Device API

| Method | Path | Body / result |
| --- | --- | --- |
| GET | `/api/companion/me` | the device itself and `features` (`["attachment-key"]`) |
| GET | `/api/companion/workspaces` | `[{ id, label, icon, color, routeKey, sites }]` a report may target. `icon` is an emoji or `img:<file>`, `routeKey` is the `ws` value of panel addresses, `sites` are enabled folders named like a site (a shared one belongs to the project with the fewest folders, a tie to none) |
| GET | `/api/companion/icons/:file` | one picture icon as `{ mime, base64 }` |
| GET | `/api/companion/resolve?packageName=&url=&screen=` | `{ best, matches[] }`: projects whose triggers match the screen |
| POST | `/api/companion/reports` | `{ workspaceId?, text, title?, status?: idea\|ready, context?, idempotencyKey? }` → `{ todoId }` |
| POST | `/api/companion/reports/:todoId/attachments` | `{ base64, filename?, attachmentKey? }`, one image per request; at most 8192 px per side and 16 million pixels, 10 per todo |
| POST | `/api/companion/context` | `{ packageName?, url?, screen?, title?, workspaceId?, source? }` |
| GET | `/api/companion/status` | latest context and the device's last 20 reports with todo status |

A report becomes a todo in the workspace's todo home. Its body is the text
followed by the screen context (app package, URL, screen, window title). A
device may attach images only to todos it created itself; anything else
answers 404. Reports are limited to 30 per minute per device, and the server
keeps the last 1000 reports of each device as proof of ownership.

### Retrying uploads

`attachmentKey` (8–120 characters of `[A-Za-z0-9_-]`) makes an attachment upload
safe to repeat after a lost response. Pick one key per image and send it again on
every retry; a server that lists `attachment-key` in `features` supports it.
The key (scoped to the device) and the SHA-256 of the received bytes are stored
on the attachment by the same write that adds it, so they survive a restart. A
repeat answers success with the original attachment and `replayed: true`, also
when the todo already holds 10 images, and parallel requests leave one file. The
same key with different bytes answers 409 `upload-key-conflict`. The key lives
as long as its attachment: after the attachment is removed, the key is free
again. Without a key every request adds an image.

A device revoked while its report or attachment request is in flight gets 401
and nothing is written.

The whole JSON request is limited to 8 MiB (`server.js`). Base64 adds a third,
so one image may be at most about 6 MiB of binary data; send JPEG or WebP for
large screens. Errors answer with a `code`: `CONFLICT` (409, an
`idempotencyKey` reused with different content), `upload-key-conflict` (409),
`LIMIT` (422),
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

URL patterns without a scheme drop both default ports (`:80` and `:443`): `localhost:80` matches `http://localhost/`. With an explicit scheme, only its default port is dropped. Revoked device history retains the newest 20 entries; revocation removes reports and in-memory context.

Explicit `https://host:80` patterns retain the `https://` prefix in storage and
in the editor: port 80 is non-default for HTTPS. They match only HTTPS on port
80 and remain unchanged on subsequent saves, including wildcard hosts and paths.
Other canonical patterns use `host[:port][/path]` without a scheme; `host:80`
and `host:443` entered without a scheme both normalize to `host` and match the
default port of either HTTP or HTTPS. Explicit `http://host:80` and
`https://host:443` also normalize to `host`. Conversely, `http://host:443`
retains both its scheme and `:443`, matching only HTTP on port 443.
