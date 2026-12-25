# Saved messages

A user can star a single user or agent message once it has a history `seq`. This is separate from
favorite chats (`favoriteChatIds` in the sidebar layout).

## Storage

`data/message-bookmarks.json`, owned by `lib/persist/message-bookmarks-persist.js` (registry id
`store.message-bookmarks`). One row per `chatId:seq`: `variant`, a text snapshot (at most 8000
characters), an optional `note` (at most 1000) and timestamps. At most 2000 rows. The project is not
stored; it is read from the chat row, so a moved or renamed chat stays correct.

Rows are removed when the chat history is removed (chat delete or "clear history", through
`deleteChatHistory` in `lib/persist/chat-history-service.js`). A row whose chat is missing for any
other reason is never returned. Archived chats keep their rows and are marked as archived.

## API

Owner only. Widget sessions, MCP integration tokens and Companion devices get `403`.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/message-bookmarks?scope=chat\|project\|all&chatId=&q=` | `q` matches chat title, message text and note. `marks` lists every saved seq of `chatId`. At most 200 `items`; `total` counts all matches. |
| POST | `/api/message-bookmarks` `{ chatId, seq, note? }` | Idempotent: `201` when created, `200` otherwise. `404 message_not_found`, `400 not_a_message`, `409 limit_reached`. |
| PATCH | `/api/message-bookmarks/:id` `{ note }` | |
| DELETE | `/api/message-bookmarks/:id` | Idempotent. |

A change broadcasts `{ type: "messageBookmarksChanged", chatId, revision }` on the chat list channel.
Clients refetch on that frame, after a socket reconnect, when the browser comes back online and when
the tab becomes visible.

## UI

- The star sits next to "copy reference" on a message. It flips at once and flips back on failure.
- **Saved** tab of the chat side panel: filter (this chat, this project, all projects), search, note,
  Open (switches project and chat, then scrolls to the message), Recall, Check, Remove.
- **Recall** adds a removable reference chip to the draft of the current chat. Chips are unique, kept
  per chat in the browser, and sent as `cretli-ref chat=<uuid> seq=<n>` lines after the typed text.
  A failed send keeps them.
- **Check** adds the chip and an editable question about the current state of the findings. It never
  sends the message.
