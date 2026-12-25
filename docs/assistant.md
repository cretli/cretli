# Chat for the Crejt AI phone app

Crejt AI (`com.crejt.ai`) can use Claude on the owner's subscription through this server. The phone never holds a
subscription login: Cretli runs the official Claude Code binary that is signed in here.

## Access

Settings → Phone → "Crejt AI" creates a one-time code (`POST /api/companion/pairing-codes` with
`{ purpose: "assistant", profileIds }`). The token it is traded for has the single scope `assistant:chat` and the
Claude accounts ticked there. The same card changes the accounts of a paired phone; an empty id is the login of this
computer. The phone chooses among them for each message. It opens no chats, files, terminal or settings of Cretli. Revoke it in the list of paired phones; a
reply under way stops within 15 seconds. Each person should use their own account.

An account that is signed out or removed is an error. The API key of this computer is never used instead.

## API

| Call | Meaning |
| --- | --- |
| `GET /api/assistant/me` | Phone name, `models` (two newest versions of each family) and `accounts`, each `{ id, label }` |
| `POST /api/assistant/replies` | `{ model, account?, system, messages: [{ role, content }], tools?: [{ name, description, inputSchema }] }` |
| `POST /api/assistant/replies/:id/tools/:callId` | `{ result }` of a tool the phone has run |

A reply is a stream of JSON lines: `start { id }`, `text { delta }`, `tool { callId, name, arguments }`, `ping`, and at
the end `done { truncated }` or `error { code, detail }`. Closing the stream stops Claude. One reply at a time per
phone, four in total.

## Voice

`/ws-assistant-live` is a spoken conversation with Gemini Live (`gemini-live-1`) on the Gemini API key of this
computer, so it is billed per use; `voice` in `GET /api/assistant/me` tells whether a key is set. The messages are
described in `lib/assistant/assistant-live.js`. The phone sends sound, its instructions, earlier messages and tools; it
never gets the key. Tools run on the phone, as in the written chat. A conversation ends after 2 minutes without a word
or 30 minutes in total; one per phone, two in total. The model remembers about the last 12 000 tokens of the talk,
because Google bills all of it again on every turn. `voice-budget` means that Google refused because of the spending
limit, quota or billing of the project. Google gets what is said and what the tools return.

## Isolation

Claude runs without built-in tools, settings, skills, `CLAUDE.md` or MCP servers of this computer, in an empty
temporary folder and without a stored session. Tools exist only when the phone offers them, and run on the phone, so
a token of e.g. domq and the consent to a change stay there. Conversations are neither stored nor logged by Cretli.

## Terms of use

For private use by the owner and people with their own subscription. Anthropic asks products offered to others to use
API keys, so this must not be part of a published app. Do not copy a subscription login to a phone.
Codex and Antigravity are not connected yet; check their terms first (Antigravity forbids use as a raw model proxy).
