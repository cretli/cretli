# Antigravity: credential-isolation audit (multi-account)

Status: **no isolation proven → singleton, legacy-only.** Audit date: 2026-12-09.
Client version under test: not installed/attested here (the official page gives no
CLI version for auth behaviour; only App v2.30.0+ / v2.38.0+ are named for
onboarding and API-key options). A full Antigravity profile adapter is out of the
multi-account tree and needs its own todo after an isolation proof.

## Primary sources (official, fetched 2026-12-09)

* <https://antigravity.google/docs/cli/install> — "Installation & auth".
  * One "unified authentication layer across Antigravity App, Antigravity CLI and
    Antigravity for IDEs": credentials are shared locally.
  * The CLI uses the OS keyring (Apple Keychain, Linux Secret Service/D-Bus,
    Windows Credential Manager); a valid "token profile" (singular) signs in silently.
  * `/logout` purges saved authentication profiles from the OS keyring — it is not
    scoped to a chosen account.
  * API key / ADC come from process environment (`GEMINI_API_KEY`, `AGY_ADC_AUTH`);
    the only documented CLI config file is `~/.gemini/antigravity-cli/settings.json`.
  * **Not documented:** a config-directory override, multiple accounts/profiles,
    per-account keyring entries, or where tokens go without a keyring.

## Findings per question

| Question | Result |
| --- | --- |
| Login isolated per account? | Not documented. Login writes the single shared keyring profile. |
| Refresh isolated? | Not documented; refresh is owned by the official client against the shared store. |
| Logout isolated? | No: documented as purging saved profiles from the keyring. |
| Store relocatable by env/flag? | No documented variable or flag. |
| Keyring / helper interaction | Native keyring shared with the App and IDEs; a keyring helper is host-wide. |
| Provider policy for several accounts | Not stated in the sources read; Cretli does not assume permission. |

## Decision

* `antigravity` stays a **singleton** adapter (`lib/integration-profiles/contract.js`):
  only `legacy:antigravity` is valid; every capability (login, refresh, resume,
  status, identity, limits) is false.
* The accounts API refuses to create an Antigravity profile
  (`profile_harness_unmanaged`) and the UI shows the harness as "host account only".
* This does not block Claude or Codex.

## What would unblock a full adapter (separate todo)

1. Official documentation (or a verified client option) for a per-account store,
   including keyring entry naming, and for logout/refresh scoped to it.
2. Two real accounts exercised on each supported OS/client version, with anonymized
   evidence (no tokens), plus provider terms permitting it.
3. Then: capability matrix like `docs/claude/credential-profiles.md`.
