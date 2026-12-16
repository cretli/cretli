# Codex credential profiles (rollout disabled)

Implemented by leaf `f1bc841d-1100-4fec-9861-dbd831b760ed`, after the shared
profile contract and Claude adapter. The shared registry and execution pins
remain authoritative; this adapter does not create another registry or change
billing account IDs. `CRETLI_INTEGRATION_PROFILES_ENABLED` still defaults off.
An explicit nonlegacy reference with the flag off is rejected, including logout
and title generation: disabling rollout must never redirect it to host auth.

## Authentication methods and evidence

The methods are independent registry `authMethod` values:

| Method | Official-client operation | Inference credentials |
| --- | --- | --- |
| `codex-cli-chatgpt` | `codex login --device-auth` | Profile `auth.json`; official client refresh |
| `codex-cli-api-key` | `codex login --with-api-key`, key on stdin | Only that profile's key; app-server login uses ephemeral storage |

Evidence checked on **2026-12-09**:

- Installed CLI **0.160.0**, SDK **0.160.0**. A local `--version` probe in an
  empty temporary home confirmed the CLI version, without login or inference.
  The installed SDK uses its supplied `env` as the child environment rather than
  merging it with `process.env` (`dist/index.js`, environment override branch).
- [Official authentication documentation](https://learn.chatgpt.com/docs/auth)
  describes separate ChatGPT and API authentication, official device-code
  sign-in, automatic token refresh, and `file` storage in `CODEX_HOME/auth.json`.
  It also describes administrator-enforced authentication settings, which can
  override user configuration. File-directory isolation alone is therefore not
  evidence that every installed platform/client configuration is isolated.
- [Official configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference)
  documents file, keyring and ephemeral credential stores.
- [Official app-server ChatGPT integration](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server)
  describes a distinct OAuth/token-sharing integration. This adapter does not
  implement that exchange or treat that page as proof that an arbitrary
  externally collected ChatGPT token is authorized. It invokes the official
  CLI sign-in flow and does not implement its own OAuth exchange.

**No real two-account or cross-platform verification was performed.** Offline
fixtures are implementation regression evidence only. Both methods have all
operational capabilities false by default. After policy and real-account checks,
an operator may attest an exact `method:platform:version` in
`CRETLI_CODEX_PROFILE_VERIFIED_CLIENTS` (comma-separated). The running binary is
version-probed; only the examined `0.160.0` version and Linux, Windows or macOS
can currently be attested. An unknown version/platform stays disabled. Attesting
one method or platform never enables another. Neither this leaf nor its tests
set an attestation in the running server. The root rollout gate remains separate.

Before attestation, verify two real accounts for the exact method, binary and
platform, including managed authentication requirements/keyring behavior,
refresh, restart, history, logout/cancel isolation and the applicable provider
policy. Record only anonymous outcomes and client versions. If that cannot be
proved, leave the capability off. The SDK exec rollback remains unavailable for
nonlegacy runs because its full child lifetime is not observable here; legacy
keeps the existing rollback. New-profile runs use the owned app-server process.

## Isolation and lifetime

A profile generation has one hash-derived managed home:
`<runtime-data>/codex-profiles/p-<hash>/g<generation>`. No label, user path or
`secretRef` becomes a directory component. Directories use mode 0700, login
files mode 0600; managed ancestors/config/auth symlinks are refused. Managed
configuration forces file credential storage instead of inheriting provider,
key helper or keyring settings. New homes are retained, excluded from backups
and protected from restore replacement. Existing `codex-home` is unchanged.

Child environments are copies. Competing `CODEX_*`, `OPENAI_*`, `CHATGPT_*`,
`AZURE_OPENAI_*` and `ACCESS_TOKEN` values are removed. A ChatGPT profile cannot
fall back to the host API key; an API profile with no key fails before spawn.
The profile home is used by thread options, models/refresh, context usage,
native-subagent history and titles. An app-server owns an immutable profile key;
its environment must match that home and each RPC revalidates the live pin.
No process pool is assumed or introduced. Any future sharing must key clients,
work queues, cancellation and session reuse by profile **and** generation.

FIFO serialization covers a profile generation's complete process/consumer
lifetime, not just its inference turn. Different profiles have independent
queues. History, title processes and model refresh use the same lock. App-server
shutdown waits for process close; model-probe timeout kills the process before
releasing its lock. An aborted waiter cannot start a process. Context is checked
again after waiting and before spawning; a stale queued generation fails closed.
Model caches live in the profile home; title cooldowns and native-history
hydration keys include the profile generation.

A native thread resumes only under its persisted chat pin/generation. The
shared execution layer pins before enqueue, freezes delegation maps and checks
cross-harness mappings. The room also rejects a changed pin. Restoring a room
from the persisted chat resolves the same directory and native thread. Legacy
threads retain their original IDs/home and require no migration or copying.
Changing accounts must create a new chat/fork without transferring its native
session. No automatic account rotation is implemented.

## Login, cancel and logout

Profile login writes through the official client into a unique staging home.
Attempts are scoped by profile/generation, owner, attempt ID and a 15-minute TTL.
Completion checks these again after the asynchronous client finishes, before
exclusive publication. Cancel/supersede/expiry/stale callbacks cannot publish.
No upstream stderr or token is returned as an error. Reauthentication never
replaces an established generation: a durable identity-established marker
requires a new generation even if an old process removed its auth file.

Logout cancels that profile's pending login, writes a permanent generation
retirement marker, and removes only its `auth.json`. An old process refreshing
its file cannot make the retired generation usable or enable re-login. Other
profiles, legacy and the host login are untouched. Cancel takes an attempt ID
and checks the owner/profile before changing it.

Profile-aware `/api/codex/*` routes accept `credentialProfileId` and
`credentialProfileGeneration` in query or body. Conflicting selectors, missing
generations and stale pins are rejected. Login start optionally accepts `apiKey`
only for the API method; status/cancel use `attemptId`. Status returns only
capability/readiness metadata. Legacy requests keep their existing response
shape and behavior. Profile quota reads are explicitly unavailable, rather than
querying host quota or writing a global limit; attribution/limits belong to
leaf 4. The UI/account selector and release approval belong to leaf 5.

## Verification

`tests/codex-profiles.test.js` runs its worker with a temporary data root and
injected environment, without mutating `process.env`. It covers interleaved
login/cancel, owner mismatch, expired/stale completion, API isolation, aborted
FIFO waiters, the **actual room runner** with two offline app-server processes,
thread persistence and restart/resume, cancel A while B runs, history, model
refresh/cache separation, titles, profile-aware routes, logout retirement and
missing-API-key failure with a poisoned host environment. The helper
`tests/helpers/codex-profile-client.mjs` performs no network requests.

The host's generated audited test catalog discovers `codex-profiles`:
`node scripts/review-verify.js codex-profiles` runs it in isolation. Existing
Codex, Claude-profile, title, harness, native-subagent and backup/registry suites
provide compatibility checks. Real account/platform proof and independent host
verification/reviews remain separate gates; mock results do not satisfy them.
