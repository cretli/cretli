# Changing a built-in Cretli MCP tool

Applies to the Cretli repository, both while developing a tool and while
reviewing a release that touches one.

1. **Where.** Tools live in `lib/mcp/builtin/*-tools.js`; the `browser_*` set is
   defined in `lib/browser/agent-tools.js`. Names and renames go through
   `lib/mcp/mcp-tool-names.js`.
2. **Name.** A full bridge name must fit the 64 character limit. A rename keeps
   the old name in the legacy map and the "Canonical name" sentence.
3. **Schema.** `inputSchema` matches what the handler reads: required fields,
   enums, bounds, `additionalProperties`. The handler still validates.
4. **Access.** `readOnly` is true only for a tool without side effects. Check the
   Plan/Ask/review modes, workspace and chat scoping, delegated, Watcher, Scout
   and widget callers, and that consent stays a human action.
5. **Results.** Harness bridges forward the text part, so it carries what the
   agent needs. Redact secrets and bound the size.
6. **Callers.** Update skills, prompts and docs that name the tool.
7. **Tests.** Cover the handler with fake services and the refusal paths, plus
   `tests/mcp-tool-names.test.js` and `tests/mcp-builtin-tools.test.js`.
8. **Loading.** A running server keeps the old code until restarted. During a
   release review, only report that a restart is needed; do not restart. While
   developing, use `server_restart` or ask the user, never `kill`.
