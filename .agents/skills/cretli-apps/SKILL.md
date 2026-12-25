---
name: cretli-apps
description: Run a temporary app and share it on the local network (LAN) through Cretli MCP tools (app_*, port_*). Use when asked to start a dev server, preview an app on a phone or another device, or give someone a LAN link, and before reaching for netsh, PowerShell or a manual port forward.
---

# Cretli apps and LAN links

Cretli starts registry apps as its own task runs and opens ports to the LAN with a
ledger, a TTL and owner consent. Use the builtin MCP tools (names may carry an MCP
prefix; search your tool list for `port_expose`). Never run `netsh`, firewall
cmdlets or `scripts/wsl-port-forward.ps1` yourself. Full reference:
`docs/apps-and-ports.md` in the Cretli repository.

## Workflow

1. **Register the app.** Add it to `.cretli/apps.json` in the workspace (`id`,
   `name`, `start` with a `taskLabel` or `command`, `ports[]`). For a LAN link the
   app must bind `0.0.0.0`, not `127.0.0.1`. `app_list` shows what is registered.
2. **`app_start { id }`** — starts it as a Cretli task run. `port-in-use` means
   another process holds the port; tell the user (only the Apps panel can take it
   over).
3. **`port_status { port }`** — confirm it is listening, on which bind, and read
   `blockCode` (`port-loopback-only`, `port-denylisted`, `port-out-of-range`).
   Fix the cause instead of retrying.
4. **`port_expose { port, ttl_ms?, reason? }`** — with policy `ask` you get
   `consent-pending`: the user answers a card in the chat (an external operator
   session: in the Apps panel, with a notification). Call it again after they
   answer. `expose-denied-user` means stop. A `pending_manual` result lists
   commands for the user; with `lastError` fix the helper first (`net_env`).
   If `net_env` or the helper reports `wsl_interop_broken`, do **not** ask the
   user to reinstall the Windows helper — WSL2 lost its `binfmt_misc`
   `WSLInterop` handler (`powershell.exe` / `netsh.exe` cannot execute); point
   them to the repair command in Settings → Network (Status / Diagnostics).
   When the user has to act in Settings → Network (install or reinstall the
   Windows helper, change the policy), show that section in the chat with
   `widget_show { type: "settings", props: { section: "connection-network" } }`
   instead of only describing where to click.
   A port no app declares is registered for you as an app (`start.external`,
   name from `reason`, `exposure: lan`), so the user finds it in the Apps panel
   with its LAN link. Cretli observes that process but never starts or stops it;
   for a process Cretli should own, register it with a `command` (step 1) and
   use `app_start`. Pass `register_app: false` for a one-off port.
5. **Share the link.** Quote only the `lanUrl` that `port_status` / `port_expose`
   returned, never a guessed address. A `lanUrl: null` comes with a `lanReason`.
6. **`port_close { port }`** when done (or let the TTL expire). You can close only
   exposures your chat (or your operator session) created; `app_stop { id }` also
   closes the app's exposures.

## Chat controls

When sharing a temporary registry app, also call
`widget_show { type: "app", props: { app_id: "<registry id>", view: "status" } }`.
Include the returned `cretli-widget id=` line verbatim on its own line so the user
can open an active LAN share and stop the app from chat. Keep the verified direct
link for the requested subpage alongside the card. Starting the app again does
not renew a LAN exposure.

For a phone on a VPN, an active LAN exposure is not proof of client reachability.
When the app supports relative URLs, offer an app widget with `view: "embed"`
through the existing authenticated Cretli connection. Declare its HTTP port and
entry path with no tool permissions. For this project's static site, use
`node scripts/package-site.mjs --preview` and serve only the printed directory.
Do not widen firewall sources based on a client address alone.
