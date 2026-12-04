# Codex setup

The Codex chat harness runs the local `codex app-server --stdio` CLI by default.
It uses the shared `/ws-agent-sdk` protocol for chat output, queue controls and
mid-turn steering. Set `CRETLI_CODEX_APP_SERVER=0` to use the official
[Codex SDK](https://learn.chatgpt.com/docs/codex-sdk) (`@openai/codex-sdk`)
with `codex exec` instead. The SDK fallback has no mid-turn steering.

The CLI and SDK are optional npm dependencies. Other harnesses work without them.
Both transports use `approvalPolicy: never`; interactive execution approvals
are disabled. Agent mode uses `danger-full-access`. Plan mode, Scout scans and
review delegations use the read-only sandbox (reviews can explicitly disable it
with `CRETLI_DELEGATION_CODEX_REVIEW_SANDBOX=0`).

## Requirements

1. **npm package** — `npm install` tries to install optional `@openai/codex-sdk` (pulls `@openai/codex` and the platform binary, e.g. `@openai/codex-linux-x64`). If you skipped optional deps: `npm install @openai/codex-sdk`. You can instead put `codex` on `PATH` or set `CODEX_BIN` / Settings `codexBin`.
2. **Billing** — pick one in Settings → Harness → Codex:
   - **ChatGPT plan (Go / Plus / Pro)** — [Codex CLI sign-in](https://learn.chatgpt.com/docs/codex/cli) via device code. Usage counts against your ChatGPT / Codex plan, not Platform tokens. Enable device-code login in ChatGPT security settings, then **Sign in with ChatGPT**. Tokens are stored in `data/codex-home/auth.json` (isolated `CODEX_HOME`, never `~/.codex`).
   - **API key** — [platform.openai.com/api-keys](https://platform.openai.com/api-keys). Set `CODEX_API_KEY` or paste it in Settings. Pay-as-you-go Platform billing. When this mode is selected, `CODEX_API_KEY` is passed to the CLI. App-server authenticates through `account/login/start` with `cli_auth_credentials_store="ephemeral"`, keeping the key in process memory and preserving the saved ChatGPT session. ChatGPT mode **strips** API-key env variables so the CLI cannot silently bill API.
3. **CLI override (optional)** — Settings `codexBin` or env `CODEX_BIN` if `codex` is not resolved from the bundled package.

Runtime data lives in `data/codex-home/` (isolated `CODEX_HOME`, never `~/.codex`).

## Create a chat

1. Confirm Settings → Harness shows Codex as ready (package + CLI + ChatGPT session or API key).
2. New chat → harness **Codex**.
3. Default model is `gpt-5.6-sol` when using an API key (override with `CODEX_DEFAULT_MODEL` or the chat picker). On a **ChatGPT plan** the picker uses the account catalog Codex writes to `data/codex-home/models_cache.json` — models that are not in that list (often `gpt-6-astra` / Sol during rollout) will 400. Fallback list for API-key mode: `gpt-6-astra`, `gpt-5.6-sol` / `gpt-5.6`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5.3-codex-spark`, `gpt-5.5`, `gpt-5.4`, `gpt-5.4-mini`.
4. Agent uses `sandboxMode: danger-full-access`; Plan uses `read-only`. `approvalPolicy` is `never` for both transports.

Stop sends `turn/interrupt` to app-server (or aborts the exec SDK stream). The next prompt resumes `codexThreadId`.

## Troubleshooting

- **Package missing** — `npm install @openai/codex-sdk`.
- **CLI not found** — install `@openai/codex`, or set `CODEX_BIN`.
- **Termux / Android (`findCodexExecutable`)** — Node reports `platform: android`, so npm skips the linux optional package. The JS wrapper then throws. Match the installed Codex version, e.g. `npm install @openai/codex-linux-arm64@npm:@openai/codex@0.160.0-linux-arm64 --force`, then restart the server. If the musl binary still fails to execute, Codex CLI is not usable on that device.
- **Missing credentials** — Settings → Harness → Codex: sign in with ChatGPT, or set `CODEX_API_KEY`.
- **Device-code login fails** — enable device-code authorization in ChatGPT security settings, then retry Sign in with ChatGPT.
- **Termux `error sending request for url (…/deviceauth/usercode)`** — the musl Codex binary cannot see Android `/etc/resolv.conf` or CA certs. Install `pkg install proot ca-certificates`, restart Cretli. Cretli then wraps `codex` with proot and sets `SSL_CERT_FILE` / `CODEX_CA_CERTIFICATE` to `$PREFIX/etc/tls/cert.pem`.
- Session resume uses `codexThreadId` stored on the chat after `thread.started`.
- Isolated `CODEX_HOME` uses `cli_auth_credentials_store = "file"` so ChatGPT tokens land in `data/codex-home/auth.json` (not the OS keyring).
- **`bwrap: Can't mkdir …/.git: Permission denied`** — Linux `workspace-write` tried to protect a missing `.git` under a workspace folder that is not a git repo. Cretli uses `danger-full-access` for Agent and `read-only` for Plan/Scout/reviews; restart the server if an old process is still on `workspace-write`.

## App-server transport and steering

App-server is enabled by default. `CRETLI_CODEX_APP_SERVER=1` still enables it
explicitly; `CRETLI_CODEX_APP_SERVER=0` restores the exec SDK. Restart Cretli
after changing the flag or updating the server code.

While Codex works, a normal send enters the queue. Use **Steer** on a queued
message or hold **Send** and choose **Steer the running turn** to inject text
through `turn/steer` with the active `expectedTurnId`.

An RPC rejection or a steer arriving during setup queues the message as a
follow-up. A steer arriving after the room becomes idle starts a normal turn.
A matching user item proves delivery even when the RPC reply is lost. Cancelling
re-queues acknowledged messages whose matching user item has not appeared yet,
at most once. A late acknowledgement after cancellation leaves the message
queued without a delivered echo. Matching uses exact text and turn id, consuming
repeated texts in order. An upstream item arriving after cancellation can still
cause a duplicate; preserving the user's text takes precedence.

Transport verification:

| Item | Evidence |
| --- | --- |
| Approval / sandbox | Fake RPC checks `never` and `read-only`. Live CLI 0.160 checks reject a file write in read-only mode and allow it in Agent mode. Interactive server requests are rejected. |
| Resume | Fake RPC verifies `thread/resume`. A real second turn recalls a value from the first turn on the same thread. |
| Cancel / steer | Fake RPC covers stale turns, setup, a lost reply after consumption, completion before the start reply, and late acknowledgement after cancel. Live steering changes the same turn's answer; cancelling queues an unseen steer once. |
| Usage | Live CLI MCP turns go through `runCodexAppServerTurn` and the production room handler. Non-zero input/output usage matches the growth of native thread totals. Fake RPC also compares the usage ledger record with the SDK record. |
| Compaction | Fake native `thread/compacted` / `contextCompaction` signals produce the same context reset as the rollout watcher. Real compaction remains untested. |
| MCP | A live isolated stdio fixture configured as the managed bridge returns a random token and an expected error. Both reach the production room handler with their result text; the failure has error status. Fake RPC verifies config forwarding and SDK parity. This does not exercise the running Cretli HTTP bridge's authentication or permissions. |
| API key | A local CLI test uses a fake key without a model call: `account/read` reports API-key mode while a pre-existing credential file remains byte-for-byte unchanged. Real paid API-key generation is not covered. |

Run deterministic transport checks:

```sh
node --test tests/codex-app-server.test.js tests/codex-app-server-auth.test.js tests/sdk-pending-steer.test.js
```

Live model checks spend tokens and require an authenticated Codex home:

```sh
CRETLI_CODEX_LIVE=1 CRETLI_CODEX_LIVE_HOME=<authenticated-home> node --test tests/codex-app-server-live.test.js
```

Without the live flag, CLI or authentication, model checks are skipped. All test
runtime data and MCP probes are isolated from the running Cretli instance.

## Native subagents (read-only preview)

Verified on **codex-cli 0.160.0** with a controlled run of the real app-server
(multi-agent is a stable, default-on feature there). Sources: the app-server docs
(<https://learn.chatgpt.com/docs/app-server>) and the JSON schema generated by
`codex app-server generate-json-schema --out <dir>` from the installed CLI.

How the protocol exposes a native child (observed, not assumed):

- A child is a separate **thread**. The parent thread emits `subAgentActivity` items
  (`kind` started/interacted/interrupted/completed, `agentThreadId`, `agentPath`);
  `collabAgentToolCall` items (`wait`, `spawnAgent`, …) carry `receiverThreadIds`
  but, for `wait`, empty states, so they are not a transcript.
- The child's own `item/*`, `turn/*` and `thread/status/changed` notifications arrive on
  the **same connection** as the parent's, tagged with the child `threadId`.
  `CodexAppServer.run` used to drop them before `onNotification`; it now passes every
  notification to an optional `observeAll` hook first (parent usage/text paths are unchanged).
- `thread/read` (`includeTurns:false`) of a child returns `parentThreadId`, `sessionId` and
  `source.subAgent.thread_spawn` (`parent_thread_id`, `depth`, `agent_path`, nickname);
  `thread/turns/list` (`itemsView:"full"`) pages its transcript. Neither subscribes, loads
  or resumes a thread, so reads start no inference. `thread/list` of 0.160 has no
  `parentThreadId` filter, so discovery follows the parent's own items instead.

Mapping to the common model: `nativeSessionId` = root `sessionId`, `nativeAgentId` = child
thread id, `invocationId` = turn id, message/tool ids = thread item ids (live and history
produce identical keys, so they dedupe). Status comes only from evidence:
`turn/completed` (`completed`/`failed`/`interrupted` → completed/failed/stopped),
or `subAgentActivity:interrupted`. Closing or losing the app-server observation marks
an unfinished child `unknown`; it proves neither success nor interruption. A turn that is in progress in history gets
no status, so a restart shows `unknown` instead of a false "completed".

Paths: the default app-server path captures live and reads history after each turn; the
SDK fallback (`CRETLI_CODEX_APP_SERVER=0`) has no child stream (`codex exec` JSONL only
carries the root thread), so it gets history-only data after the turn. History reads run a
short-lived app-server in the server-owned `CODEX_HOME`, start from the chat's stored
thread id, follow only threads that name their announcer as parent, and are bounded
(64 agents, depth 4, 20 pages, 32 MiB, 45 s).

Limitations: a child's spawn prompt is only known when a `spawnAgent` call item exposes
it; child events that arrive before the parent announced the child are recovered by the
post-turn history import; this adapter neither reads child usage nor adds ledger entries;
the existing parent usage path is retained. Send/interrupt/resume of a child are not offered.

Turn ordering mappings are persisted internally and restored before live capture. A late
item or completion without a known native turn ordering cannot promote an invocation.
Exec history can omit `startedAt`: ascending native history order supplies an adapter
sequence in that case; it is not presented as a native timestamp. Ordinary `sendInput`,
wait, and close targets do not discover children. Discovery requires a native spawn or
activity item under a known ancestor, or a child thread explicitly naming that ancestor.

Verification (CLI and SDK 0.160.0): controlled isolated Cretli runs exercised both
transports with two real children, a second turn of the same child, shell output,
WebSocket reconnect and server restart without duplicate transcript entries. Both
reported one parent usage measurement; history/viewer reads started no new turn.
Project Playwright tests also open the persisted real Codex artifacts in the shared
read-only viewer. These checks do not add controls for child send/resume/interrupt.

The current parent-turn lifecycle closes its app-server. In a controlled run a child
was still active when the parent finished; after transport close, native history
reported `interrupted`. The adapter first emits `unknown`, then accepts that native
history evidence as `stopped`. It does not keep Codex children alive independently.

Focused verification and persisted-artifact UI test:

```bash
node --import ./tests/helpers/isolated-data-dir.js --test tests/codex-native-subagents.test.js tests/codex-app-server.test.js tests/codex-app-server-auth.test.js tests/codex-event-normalizer.test.js tests/claude-native-subagents.test.js
CODEX_NATIVE_VIEWER_ARTIFACT=/tmp/codex-acceptance/viewer-artifact.json PLAYWRIGHT_BROWSERS_PATH=0 node node_modules/playwright/cli.js test --config=playwright.native-subagents.config.js
```

The artifact must come from a controlled real run and contain API `agents` and
`pages` keyed by projection id. Without it the optional Codex artifact case is skipped;
the shared UI regression cases still run.
