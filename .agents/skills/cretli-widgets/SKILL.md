---
name: cretli-widgets
description: Build or fix a custom chat widget package (.cretli/widgets/<id>/) shown in a Cretli chat. Use when asked for an interactive card, mini dashboard or own UI in chat. Not for built-in todo or decision cards.
---

# Cretli custom widgets

A custom widget is a folder of static files rendered in the chat as
`custom:<id>`. If a built-in type already fits (`todo`, `decision`, `app`,
`usage`, ...), use `widget_show` directly instead.

## Steps

1. `widget_list` - existing built-in types, packages and app widgets.
2. Write `.cretli/widgets/<id>/widget.json` and `index.html`. `id` equals the
   folder name (`^[a-z0-9][a-z0-9-]{0,62}$`).

   ```json
   { "id": "todo-ready", "title": "Ready todos", "entry": "index.html",
     "height": 260, "permissions": { "tools": ["todo_list"] } }
   ```

   Manifest fields: `id`, `title`, `description`, `version`, `entry`,
   `propsSchema`, `permissions { tools, csp }`, `height`. Unknown fields are
   errors.
3. `widget_validate { id }` - fix every error before showing it.
4. `widget_show { type: "custom:<id>", props }` and put the returned
   `cretli-widget id=` line in the reply.

## Rules

- Limits: 64 files, 1 MiB per file, 2 MiB total, 5 directory levels. No symlinks
  or hidden files.
- No `csp` means no network. CSP sources are public `https` / `wss` origins only.
- The human approves each exact version (hash of all files) on a trust card, and
  mutating tools need a second card. Editing a file needs a new approval. Never
  answer or work around these cards.
- Widgets may call only an allowlist of built-in tools: `todo_list`, `todo_show`,
  `todo_next_ready`, `todo_create`, `todo_update`, `doc_list`, `doc_search`,
  `doc_read`, `doc_backlinks`, `app_list`, `model_list`, `harness_list`,
  `wmem_list`, `wmem_add`, `wmem_delete`, `chat_list`. They are pinned to the
  chat's workspace; mutating ones also need the chat in Agent mode.
- Never ask for a secret in a widget: use `secret_request`.

## Talking to Cretli from the page

The frame speaks JSON-RPC 2.0 over `postMessage` to `window.parent`: method
`tools/call` with `{ name, arguments }` returns `structuredContent`; `ui/message`
with `{ role: "user", content: [{ type: "text", text }] }` puts text in the
composer without sending it. Accept only messages whose `event.source` is
`window.parent`. Render data with `textContent`, never as HTML.
