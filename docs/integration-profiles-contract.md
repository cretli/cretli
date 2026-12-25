# Integration credential profiles (shared contract)

Code: `lib/integration-profiles/` (`contract.js`, `execution.js`, `registry.js`,
`migrate.js`). Tests: `tests/integration-profiles-contract.test.js` (pure contract,
migration on the legacy and SQLite chat backends) and
`tests/integration-profiles-execution.test.js` (chat runs, delegations, recovery
and watcher cycles with the gate on). Both run through the dynamic review-verify
catalog (`tests/<id>.test.js`), so a running host can verify them without a restart.

## Identity model

`credentialProfileId` identifies the authentication context selected for an
executor. It is separate from billing `accountId`: billing identity remains
unknown (`''`) until an adapter confirms it. Registry rows
(`data/integration-profiles.json`, written atomically) hold only: id, harness,
label, auth method, isolation, status, identity generation, endpoint (plain
origin/path; userinfo, query strings and token-like values are rejected), a
protected-store reference and an optional confirmed billing account reference.
Tokens and host keychain contents are never imported into the registry.

Adapters declare `isolation` as `profile` or `singleton` and positive
capabilities (`login`, `refresh`, `resume`, `status`, `identity`, `limits`).
Missing capabilities are false. A singleton adapter accepts only its
`legacy:<harness>` profile. A profile must be active and match the requested
harness and adapter isolation. A missing, archived, unavailable or mismatched
profile fails closed; no caller chooses another profile implicitly.

## Where a profile is pinned

| Record | Fields | Written |
| --- | --- | --- |
| Chat | `credentialProfileId` (immutable), `credentialProfileMap` (`{ harness: profileId }`, immutable once set), `credentialProfileGeneration` | shared chat creation or historical migration |
| Run / attempt / queued prompt (recovery store) | `credentialProfileId` + `credentialProfile` snapshot `{ id, harness, identityGeneration, authMethod, endpoint, accountId }` | before the executor is started (durable intent) |
| Delegation job | `executor.credentialProfileId`, `executor.credentialProfileGeneration` | before the job is queued |
| Watcher active cycle | `credentialProfileId` (orchestrator), `credentialProfileMap` (executors) | before the orchestrator chat is created |

Defaults are read only when a NEW chat or a NEW watcher cycle is created
(`pinNewChatProfile`): the harness default becomes the pin and the usable defaults
of every harness are frozen into `credentialProfileMap`. Retries, restarts,
queued prompts, recoveries and delegations read the stored values and never
re-read defaults, so changing a default after enqueue affects only new chats.

## Execution rules

- **Chat run** (`resolveChatRunProfile`): the pinned profile must be usable for
  the chat harness. If the chat has a native session (harness session/thread id)
  and its `credentialProfileGeneration` differs from the profile's current
  `identityGeneration`, the run is refused with
  `profile_identity_generation_stale` (a re-authorized identity never continues a
  native session of the previous one). A chat without a native session adopts the
  current generation. The resulting snapshot is stored on the run record.
- **Recovery resume**: `defaultCheckCredentialProfile` re-checks the run snapshot
  (profile present, same harness, same generation) before limits and any adapter
  call; a refusal is `status: profile_blocked`. Runs written before the snapshot
  existed are allowed (legacy execution).
- **Delegation** (`resolveDelegationCredentialProfile`), resolved once before the
  job is queued: a child on the parent's harness inherits the parent pin (an
  explicit different id is `profile_pin_conflict`); a child on another harness
  uses an explicit `executor.credentialProfileId`, else the parent's frozen
  `credentialProfileMap` entry, else — only for a parent pinned to a `legacy:*`
  profile — that harness's legacy profile; otherwise `profile_cross_harness_unmapped`.
  The child chat stores the job profile and inherits the parent map. A resumed
  child chat pinned to another profile fails with `profile_resume_mismatch`, and
  resume-source matching (`sameExecutorConfig`) treats a different profile or identity generation as a
  different executor (rows without a profile count as the harness legacy profile).
- **Watcher cycle**: the orchestrator pin and the executor map are stored on the
  active cycle before the chat exists; a replay of the same cycle reuses them. No
  usable default for the orchestrator harness fails the start (no chat is created).
- **Fork** inherits the source pin, generation and map. An explicit account
  change creates a new chat/fork; native sessions never move between profiles.

## Migration

Legacy migration first commits deterministic `legacy:<harness>` metadata, then
pins chat rows (`credentialProfileId`, `credentialProfileGeneration: 1`) without
changing activity timestamps, chat IDs, native session IDs, history directories or thread IDs. Each
write is atomic; replaying after an interruption pins only the rows still
unpinned, and a second run is a no-op. The same operation runs through the active
legacy or SQLite chats facade. It does not infer a billing identity and does not
copy credentials from the host. Migration seeds missing legacy defaults and preserves
explicit defaults, including registries from the initial implementation. There is no
creation-time cutoff: with the flag on every new chat is pinned or rejected at
creation, so a parentless unpinned chat can only have been created while the flag
was off (flag on, off, on) and is pinned to its legacy profile on the next
migration; the parent/map rule below is what prevents a silent fallback. New chats use the common persist creation boundary,
including MCP and analysis forks. Nonlegacy descendants without a cross-harness
mapping fail closed before creation. Public chat PATCH never accepts profile ids,
generations, maps, migration markers or local-harness trust markers.

Built-in legacy adapters derive from `VALID_TRANSPORTS`. OpenRouter, ZAI, MiMo
and verified local plugins expose only a singleton legacy contract with all
capabilities disabled. Local creation preserves its server-verified transport
marker; unknown historical transport strings use the same SDK normalization as
the runtime. This contract does not grant plugin execution or server-run support;
the existing plugin loader and runtime gates still apply.

Profile configuration refusals stop watcher starts as `needs_human` without
adding harness infrastructure failures/backoff. A failed durable cycle pin
prevents chat creation. Recovery checks profiles before limits or adapters;
queued delegations reject a changed identity generation and new delegations
exclude old generations from native-session source selection.

## Rollout gate

Everything above is gated by `CRETLI_INTEGRATION_PROFILES_ENABLED=1`, read on
every call, and the gate defaults off until all rollout leaves are complete.
With the gate off no pin, snapshot or map is written and existing execution is
unchanged. Provider-specific multi-profile isolation (process environment and
managed directories per profile), billing attribution and the account UI belong
to later leaves of the rollout.

Claude adapter: see [docs/claude/credential-profiles.md](claude/credential-profiles.md).

Codex adapter: see [docs/codex/credential-profiles.md](codex/credential-profiles.md).
Its ChatGPT/API methods remain separately capability-gated, with no real-account
attestation supplied by the implementation leaf. An explicit nonlegacy Codex
reference fails closed when rollout is disabled; legacy requests remain unchanged.

## Account management API and UI

User guide and rollback: [integration-accounts.md](integration-accounts.md). Code:
`lib/integration-profiles/management.js`, `lib/routes/integration-profiles-routes.js`; UI in
`app_front/features/accounts/`. Test: `tests/integration-accounts.test.js` (mock adapters;
not provider evidence) and `tests/accounts-ui.test.js`.

* `GET /api/integration-profiles` — secret-free listing (state, capabilities per adapter/method,
  defaults); `POST` creates a signed-out managed account; `PATCH /:id` renames;
  `POST /:id/archive` (needs `credentialProfileGeneration`); `PUT /defaults/:harness`.
  Widget/MCP callers get 403; errors carry only a stable `code`.
* New chat / fork accept `credentialProfileId` (+ generation); the server validates harness,
  status, generation, capability and sign-in before pinning. A fork with another account is a
  new chat pinned to it and never carries a native session id; the source chat is unchanged.
* Claude `login/*` and logout need the current generation for a managed id; with the gate off a
  managed id is refused instead of silently becoming the host login. Codex routes already
  required it. `GET /api/codex/plan-limits` with a managed profile answers "unavailable"
  (unknown), never the host quota.
* `POST /api/harnesses/:id/usage-limit/clear` without a selector is the legacy endpoint: it
  removes only unmanaged (no/`legacy:` profile) rows and never managed-profile quota. With
  `credentialProfileId` + `credentialProfileGeneration` in the body it clears exactly that
  profile's rows (profile B keeps its quota). A malformed, partial, stale, archived or unknown
  selector fails closed (400 `profile_selector_*` / 409) and removes nothing.
* Antigravity: singleton, legacy-only; audit in
  [antigravity/credential-profile-isolation-audit.md](antigravity/credential-profile-isolation-audit.md).

### MCP delegation account choice

The optional credential_profile_id on delegation_start accepts a verified
profile id or auto. Omission retains the frozen map. Explicit requests fail
closed when profiles are disabled. Auto only compares new cross-harness
delegations and keeps the normal resolver for continuations and same-harness
children. It compares matching sets of fresh provider windows, including
model-specific limits, by the smallest percentage left after reservations.
Missing baseline data, a tie or incomparable windows preserve the pin.
Archived or locked alternatives cannot win. The choice is frozen before
enqueue. Idempotency hashes the request option, not changing quota readings.
