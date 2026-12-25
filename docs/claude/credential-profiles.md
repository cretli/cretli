# Claude credential profiles (multi-account adapter)

Code: `lib/claude/claude-profile.ts` (context, capability matrix, env, lock),
`claude-profile-login.ts` (attempt-scoped login), `claude-profile-login-client.ts`
(official-client driver), wiring in `claude-api-key.ts`, `claude-models.ts`,
`claude-plan-limits.ts`, `claude-native-subagents.ts`, `claude-agent-ws.ts`,
`lib/native-subagents/claude-env-cache.js`, `lib/routes/claude-routes.js`.
Test: `tests/claude-profiles.test.js` (picked up by the dynamic review-verify
catalog). Shared contract: `docs/integration-profiles-contract.md`. The feature
stays behind `CRETLI_INTEGRATION_PROFILES_ENABLED=1` (default off).

## Model

* `legacy:claude` (or the gate off) keeps today's sources and priority unchanged
  (`CRETLI_CLAUDE_CONFIG_DIR`, `claude-home`, `CLAUDE_CONFIG_DIR`, `~/.claude`,
  Keychain probe, API key, provider switches).
* A new profile (`authMethod = claude-cli-config-dir`, no endpoint override) owns
  `<data>/claude-profiles/p-<sha256(id)[:24]>/g<identityGeneration>` (0700).
  Paths never contain user text; symlink escapes are refused.
* Process env is built as a copy (never `process.env` mutation) with every
  `ANTHROPIC_*`, `AWS_*`, `CLAUDE_CODE_USE_*`, `CLAUDE_CODE_OAUTH*`,
  `CLAUDE_CODE_API*`, `GOOGLE_APPLICATION_CREDENTIALS`, `CLOUD_ML_REGION` removed
  and `CLAUDE_CONFIG_DIR` set to the profile dir. A signed-out or unverified
  profile throws (`claude_profile_not_authenticated`,
  `claude_profile_capability_unverified`): no API-key or host-login fallback.
* Identity change = new generation (new directory) or new profile; a re-login that
  cannot be confirmed as the same account is refused (`profile_identity_changed`,
  `profile_identity_unconfirmed`) and never replaces the store an active process
  reads. Native sessions are valid only for their profile+generation
  (`profile_resume_mismatch`, `profile_identity_generation_stale`).
* Keys: auth signature of the process start key, the env memo
  (`profileId@gN`), native-subagent history/freshness, and run lock all include
  profile+generation. Models and plan limits for a profile never read the host API
  key, the process-wide catalog caches or the ephemeral usage read (static catalog /
  live session only).

## Login, refresh, logout

Provider policy forbids Cretli from collecting or exchanging Claude.ai credentials,
so there is **no hosted PKCE for profiles**. Login drives the unmodified official
`claude auth login` into a per-attempt staging dir. An attempt is bound to
`attemptId + profile generation + owner (x-cretli-client-id) + 15 min TTL`; a newer
start supersedes (cancels) the older attempt of the same profile only; after the
client returns, owner/TTL/generation/currency are re-checked before the login file
is moved into the profile dir. Late, expired, cancelled, foreign-owner,
foreign-profile or stale-generation callbacks are rejected and write nothing.
Refresh is performed by the official client inside the profile dir only; Cretli never
refreshes. Logout removes only that generation's `.credentials.json` and cancels its
attempts and permanently retires the generation with a tombstone; re-login requires a new generation/profile. Identity history survives logout. Routes: `GET /api/claude/status`, `GET /api/claude/models`,
`POST /api/claude/login/{start,complete,cancel,logout}` take `credentialProfileId`;
without it the legacy flow is unchanged.

## Same-profile concurrency

Runs of one profile are not serialized (`parallelSameProfile` follows `verified`).
The Claude CLI serializes refresh of the rotating token in a shared config dir
itself, with a cross-process auth refresh lock that takes over from a dead
holder. Cretli used to queue whole runs per profile FIFO; that made every
Claude chat wait behind any running chat, delegation or watcher cycle, and a
run that died without releasing stalled the profile until a server restart.
`acquireClaudeProfileRunLock` is kept as the single place for a future guard and
only refuses a start that was already cancelled. Nonlegacy streaming sessions are
still closed and their consumers awaited when a run ends; legacy sessions retain idle reuse.

## Capability / verification matrix

Sources (fetched 2026-12-09, no secrets):
[legal-and-compliance](https://code.claude.com/docs/en/legal-and-compliance) —
developers "may not collect, store, or intermediate Claude.ai credentials or session
tokens"; [authentication](https://code.claude.com/docs/en/authentication) — one
`CLAUDE_CONFIG_DIR` per account; credentials in `<dir>/.credentials.json`
(Linux/Windows); macOS Keychain entry keyed to the directory; Console sign-ins without
an API key are stored outside the directory and are NOT separated.
Real-client version and behavior were not verified in this fix.

| Method / platform | Documented | Verified here | Capability |
| --- | --- | --- | --- |
| Hosted PKCE login for a profile (any OS) | forbidden by policy | n/a | **false, never** |
| Official CLI login into profile dir, Linux | yes (file store) | no (no 2-account run) | false until attested |
| Same, Windows | yes (file store) | no | false until attested |
| Same, macOS | yes (Keychain keyed to dir) | no (no macOS host) | **false, unsupported even with attestation** |
| Console sign-in without API key | not dir-isolated | no | unsupported |
| Per-profile API key / Bedrock / Vertex | needs secret store (later leaf) | no | unsupported |

An operator who has really verified two accounts on a platform sets
`CRETLI_CLAUDE_PROFILE_VERIFIED_PLATFORMS=linux` (comma list); only then do
login/status/run/models/history/logout turn on for it.

## Known limits

Real-client and macOS Keychain behaviour, and two real accounts, were not exercised;
tests use fake login clients and temp dirs. Title generation refuses isolated Claude stores. For other nonlegacy source chats,
`chat-title-profile-context.js` resolves the selected provider through the shared
delegation resolver: the same harness inherits the pin, another requires the
chat’s frozen `credentialProfileMap`. Current title adapters support only legacy
authentication; an explicit map to a legacy profile is allowed and its execution
context reaches the adapter/runner. Missing maps, stale pins and unsupported
nonlegacy target stores fail before generation, without host fallback. The Chrome bridge and
Remote Control still call `buildClaudeProcessEnv()` without a profile (host-level,
legacy sources); chat-run paths always pass the chat's pin. Retention pruning does not
yet walk `claude-profiles/`. Profile management UI/API and billing belong to later leaves.
