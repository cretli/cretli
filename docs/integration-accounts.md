# Integration accounts (user guide, operator notes)

Feature flag: `CRETLI_INTEGRATION_PROFILES_ENABLED=1`. **It stays off by default.** With
the flag off, nothing here is written or enforced and Cretli behaves as before
(host account only; the Accounts panel says the feature is off).

Technical contract: [integration-profiles-contract.md](integration-profiles-contract.md).
Adapters: [Claude](claude/credential-profiles.md), [Codex](codex/credential-profiles.md),
[Antigravity audit](antigravity/credential-profile-isolation-audit.md).

## What you can do (Settings → Accounts)

* List accounts per harness with a friendly label and state: *Ready*, *Signed out*,
  *Not verified* (the adapter capability is not attested on this host), *Archived*,
  or *Host account* (legacy).
* Create a labelled account (Claude, Codex), sign in / cancel / sign out through the
  official client, rename, archive.
* Choose the **default account for new chats**. It never moves existing chats,
  queued prompts or running turns: each chat is pinned to its account at creation.
* Choose an account in the **new chat** dialog. The chat header shows the pinned
  account (and a warning when it is signed out or archived).
* Pick the account together with the model: with two or more usable accounts of a harness,
  every harness/model list shows one group per account (*Show accounts separately in model
  lists* in Settings → Accounts, on by default, synced across devices). Picking another
  account in the toolbar of an open chat starts a new chat, like a harness change.
  Group headings show the weekly plan usage of that login when the provider reports a
  percentage; opening a list refreshes each login at most once every 5 minutes.
  The mark on the bar is the elapsed part of the week and the signed number is the distance
  from an even pace: `+` over it, `−` budget to spare. Outdated readings show no pace.
* **Change the account of an existing chat** = *Fork with another account*: a new chat
  with the Cretli history, pinned to the chosen account. The native session/thread of
  the old account is never resumed and the old chat keeps its account.
* Archiving blocks new chats, runs and delegations for that account, keeps history and
  the credential store, and never falls back to the host or another account. A signed-out
  account gives a readable error instead of a fallback.
* Plan limits, health and model catalog for a chat use its pinned account; without data
  they show "unknown" rather than the host or another account's numbers.

## Authorization model

The existing Cretli model only: session cookie, CSRF header, origin checks for HTTP/WS,
and widget/MCP tokens refused on every account route. There are no roles. Old
endpoints without a profile selector bind to the legacy host account; an explicit
managed id needs the current generation (and, with the flag off, is refused).

## Rollback and migration

* Rollback: unset the flag and restart. Registry `data/integration-profiles.json` and
  chat pins stay on disk and are ignored; legacy behaviour is unchanged. Managed profile
  directories (`data/claude-profiles/`, `data/codex-profiles/`) are not deleted.
* Migration: `legacy:<harness>` rows are seeded on demand; existing chats are pinned to
  them only when the flag is on (no history rewrite, ids and sessions preserved).
* Enabling again later re-uses the same registry.

## Before the flag is enabled (post-integration attestations)

Mocks and fake clients in tests are **not** evidence. Required first, per supported
OS and client version, anonymized (no tokens/emails):

* Claude (todo 5abcc6f1): two real accounts, Linux/Windows file store; macOS stays
  hard-off (Keychain is not implemented). Then set `CRETLI_CLAUDE_PROFILE_VERIFIED_PLATFORMS`.
* Codex (todo 1ed9999e): two real accounts for the ChatGPT and API-key methods with the
  attested client version; then `CRETLI_CODEX_PROFILE_VERIFIED_CLIENTS`.
* Dated provider-policy sources are listed in the adapter docs.
