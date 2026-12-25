---
name: cretli-diagnostics
description: Find out why Cretli itself fails from a chat - a missing or failing MCP tool, a harness that will not start, a lockout, a blocked run. Use before restarting anything. Not for bugs in the user's app.
---

# Cretli diagnostics

Read first, change nothing. Report the observed code or status, then the fix or
the human action. Never read credentials, `.env` or `data/` files to diagnose.

| Symptom | Read | Then |
|---------|------|------|
| External MCP tool missing or failing | `mcp_list`, `mcp_status` (cached) | `mcp_refresh` reconnects and re-lists; schemas may appear only next turn |
| Harness or delegation will not start | `harness_list` (enabled, ready, delegate, review), `model_list` with `enabled_only=true` | a usage lockout: only if `widget_show` offers that type, `widget_show { type: "harness_unlock", props: { harness } }`; otherwise ask the human to open harness diagnostics |
| Quota or cost question | `usage_plan_limits`, `usage_summary` | report the reset time |
| What context a run received | `context_manifest` (`delegation_id` for a child) | compare with the parent |
| Prompt cache looks cold | `cache_freshness` | local read, it sends no model request |
| LAN link or port fails | `port_status`, `net_env` | see [cretli-apps](../cretli-apps/SKILL.md) |
| Page preview fails | the `browser_*` error code | see [cretli-browser](../cretli-browser/SKILL.md) |
| Delegation stuck or failed | `delegation_show` | see [recovery](../cretli-multi-harness/references/recovery.md) |
| Watcher does not start work | `watcher_status` | see [cretli-watcher](../cretli-watcher/SKILL.md) |

`server_logs` and `server_audit` are about the user's linked remote servers, not
the Cretli process.

## Restart

Only when a restart is really the fix (for example new backend code): use
`server_restart { confirm: true, reason }`. The server is shared by all
workspaces. The default `drain` mode refuses while runs or unanswered questions
exist; on refusal wait or ask the user. `mode: "fast"` interrupts running agents,
so use it only when the user asks. Never use `kill`, `systemctl` or a second `npm start`.

A built-in tool missing after a code change in the Cretli repository: see
[mcp-changes](../cretli-release/references/mcp-changes.md).
