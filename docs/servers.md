# Server audit (read-only snapshots)

Cretli can read the security state of registry servers (Projects → host card →
**Security**) over SSH with a dedicated, restricted **audit key**. The server
side (forced-command agent, root helper, installer, snapshot schema) lives in
[`scripts/server-agent/`](../scripts/server-agent/README.md); this page covers
the Cretli side: the key, the installer packages, the collector and the stored
snapshots.

Code: `lib/servers/` (`audit-key.js`, `installer.js`, `collector.js`,
`snapshot-store.js`, `audit-key-store.js`), routes in
`lib/routes/servers-routes.js`, UI in `app_front/features/servers/`.

## Audit key

- **Projects → Keys → Server audit → Create audit key** runs
  `ssh-keygen -q -t ed25519 -N '' -C cretli-audit-<instanceId> -f ~/.ssh/cretli-audit-<instanceId>`
  (argv, no shell). The private file is `0o600` and is the **only private key
  Cretli creates**. Cretli never opens it: it checks existence with `lstat`,
  sets the mode with `chmod` and passes the path to OpenSSH as `IdentityFile`.
  It is not stored in `data/`.
- The key has **no passphrase**. Any process running as the Cretli user
  (agents included) can use it. The servers limit what it can do: `restrict`,
  `from=` and the forced `cretli-agent` command (read-only verbs only).
- The fingerprint appears in the key inventory (Projects → Keys) with the
  badge **audit key** (`role: audit`).
- **Rotate key** creates the next generation `cretli-audit-<instanceId>-<n>`
  and makes it current. The old pair stays on disk, listed as "old key still on
  disk". Install the new packages on every server, then **Delete old key**: the
  route requires `confirmInstalled: true` and only then unlinks both files.
  Existing files with a Cretli name are never overwritten; a taken name is
  skipped.

State (public data only) is kept in `data/server-audit.json` (`0o600`):
`settings.fromAddresses`, the key generations, the parameters of the last
generated package per server, and the bastions proven to forward
(`audit-jump-ready`).

## Settings: `serverAudit.fromAddresses`

Projects → Keys → Server audit → **Cretli addresses (from=)**: up to 20 IPv4/IPv6
addresses or CIDRs, validated like the installer's `--from`. They are the
addresses Cretli connects **from**, as seen by servers reached directly and by
bastions. An empty list blocks every package that needs it (the
"Generate packages" button is disabled with an explanation).

## Installation ("Prepare audit")

Host card → **Security** → **Prepare audit** shows one package per **server
identity** (`hostname:port`, lower case). Registry hosts that reach the same
server (for example directly in one environment and through a bastion in
another) share one package with the union of their roles and `from=`, because
the installer keeps exactly one managed `authorized_keys` line per server.

| Path to the server | Role | `--from` |
| --- | --- | --- |
| reached directly | `--target` | `serverAudit.fromAddresses` |
| behind a bastion | `--target` | the bastion's `egressAddress` |
| both | `--target` | union of both |
| used as `jumpHostId` | `--bastion-for <HostName>:<port>` per target | `serverAudit.fromAddresses` |

- A host record used as a bastion is **bastion-only**: its line gets
  `restrict,port-forwarding,permitopen="<target>:<port>",from=…,command="/bin/false"`.
  To audit the bastion server as well, register it a second time as a plain
  host; both records merge into one package with `--target` and the
  `--bastion-for` list.
- `permitopen` uses exactly the `HostName` string of the target that the
  collector writes in its temporary config (sshd compares it literally), so
  keep the hostname of the target record identical to what the bastion
  resolves.
- **`from=` behind a bastion**: the target sees connections from the
  bastion, not from Cretli. Set the bastion host's **Egress address** (edit the
  host, or `PATCH /api/projects/hosts/:hostId/egress-address`), the
  address/CIDR the bastion uses towards its targets. Without it the target
  package is blocked. For the bastion itself `from=` is the public address of
  Cretli (`fromAddresses`).
- **Generate packages** renders `install.sh.tmpl` with the audit public key and
  instance id and returns, per server, the files (`install.sh`, `cretli-agent`,
  `root-helper`, `uninstall.sh`) as one self-extracting script to download or
  copy. Running it extracts the files into a fresh `/tmp/cretli-audit.*`
  directory and prints the install command, for example
  `sh install.sh --bastion-for db.internal:22 --from 198.51.100.7`. **A human
  reviews and runs it as root**; Cretli never logs in as root and never runs it.
- Each generated package records a hash of its parameters. A later change —
  a new target behind a bastion, a changed `egressAddress` or `fromAddresses`,
  a rotated key — marks the affected packages **outdated** ("Update on the
  bastion" / "Update on the server"); re-run the regenerated package, which
  replaces the single managed line.
- A bastion is shown as **audit-jump-ready** only after a successful collector
  connection through it.

## Collector ("Refresh")

Host card → Security → **Refresh** (human only in this stage; no MCP tool):

```
ssh -F <private tmp config 0o600> -- <alias> snapshot
```

- The temporary config (`lib/projects/ssh-tmp-config.js`) has one full block
  per hop. **Every hop uses the audit key** as user `cretli-audit` with
  `IdentitiesOnly yes`, `PreferredAuthentications publickey`, `BatchMode yes`,
  `StrictHostKeyChecking yes` and `UserKnownHostsFile ~/.ssh/cretli-known_hosts`.
  A personal key is never used, not even on the bastion.
- A hop whose host key is not in `cretli-known_hosts` returns
  `host-key-unknown` **without connecting**; confirm it once with the key test
  (Projects → host → Check key).
- Limits: 30 s timeout, stdout ≤ 1 MiB, JSON validated against
  `scripts/server-agent/snapshot.schema.json` (ajv, draft 2020-12). An
  unsupported `schemaVersion` is rejected before validation. One attempt per
  refresh, never retried and never with another key.
- Results: `ok`, `host-key-unknown`, `host-key-changed`, `rate-limited`,
  `timeout`, `output-too-large`, `invalid-json`, `unsupported-schema`,
  `schema-invalid`, `jump-needs-audit-key` (the bastion refused the audit key:
  install the bastion package), `jump-target-not-permitted` (the bastion
  refused the channel — `administratively prohibited` / `open failed`: its
  package is outdated), `target-auth-denied` (the target refused the key: check
  `egressAddress` / `from=`), `bastion-only`, `error`.

### `audit` pool

The shared endpoint limiter (stage 2) has an `audit` pool: at most **6
connections per endpoint per hour**, shared by the manual refresh, the daily
job (stage 5) and agent tools (stage 6). A connection through a bastion counts
for **both** endpoints. Agent calls may use at most 4 of the 6: they start only
while fewer than 4 connections were made in the window, so 2 stay available to
the schedule and the human. The 7th connection in an hour (or the 5th agent
call) returns `rate-limited` without running ssh.

## Stored snapshots

`data/server-snapshots/<hostId>/<ISO>.json` (`:` replaced by `-` in the time),
files `0o600`, directories `0o700`, the newest **60** per host kept. Each
record holds the time, the caller (`manual`), the bastion used and the
validated snapshot. The Security section shows the newest one: OS, kernel,
pending updates, privileged accounts, authorized keys and listening ports.
Values reported by the server (key comments, user, process and package names)
are rendered **as text only** (Lit escaping, no `unsafeHTML`) and visually
marked as server data.

## Rules

Deterministic rules (no LLM) turn snapshots into findings. Code:
`lib/servers/access-grants.js`, `lib/servers/rules.js`,
`lib/servers/findings-store.js`; tests on fixture pairs in
`tests/fixtures/server-snapshots/` (`base.json` plus one file per case).

### Access grants and expected access

A **grant** is one `authorized_keys` entry of one account:
`{ account, fingerprint, options: { command?, from?, restrict, other[] } }`.
The key inventory (Projects → Keys) only says whether a fingerprint is known;
it is **not** a list of allowed access. **Expected access** of a host is the
grants of its first snapshot (the baseline, stored once in the findings file
because old snapshots are pruned) plus grants a human acknowledged. One
`(account, fingerprint)` pair can have several expected option variants.

### Rule list

`evaluateRules(previous | null, current, { keyInventory, expectedAccess, collectorHistory, snapshotHistory })`
returns findings `{ id, key, ruleId, severity, hostId, title, details, episodeId, firstSeen, lastSeen, state }`.

| Severity | Rule id | Fires when |
| --- | --- | --- |
| critical | `grant-unknown-key` | a grant's fingerprint is not in the key inventory (also on the baseline) |
| critical | `account-uid0-new` | an account gains uid 0 or a new uid 0 account appears |
| critical | `host-key-changed` | the last collector result was `host-key-changed` |
| high | `grant-new` | a known fingerprint on an account where it was not expected |
| high | `grant-restriction-lost` | the grant lost `command=` / `from=` / `restrict` that **any** expected variant had |
| high | `grant-options-changed` | other option change of an expected grant (for example a wider `from=`) |
| high | `account-new-privileged` | a new account with a login shell or in `sudo`/`wheel` |
| high / medium | `sshd-config-changed` | `sshdConfigHash` changed; medium with annotation `openssh-upgrade` when the `openssh-server` version changed between the snapshots |
| high / medium | `sshd-config-files-changed` | `sshdConfigFilesHash` changed (catches edits inside `Match` blocks); same openssh downgrade |
| high / medium | `match-blocks-appeared` | `matchBlocks` went from `false` to `true`/`unknown`; same openssh downgrade |
| high | `authorized-keys-file-changed` | `AuthorizedKeysFile` changed (never downgraded) |
| high | `alt-auth-sources` | `AuthorizedKeysCommand`, `AuthorizedPrincipals*` or `TrustedUserCAKeys` is set |
| high | `password-authentication` | `PasswordAuthentication yes` |
| high | `permit-root-login` | `PermitRootLogin` other than `no` / `prohibit-password` |
| high | `password-unlocked` | a locked password of an existing account became set or empty |
| high | `audit-jump-config-modified` | the Cretli bastion drop-in differs from the template |
| high | `port-new-public` | a new listening port outside loopback |
| high | `login-new-network` / `login-new-account` | a successful login from a /24 (/48) or to an account not seen in earlier snapshots |
| high | `security-updates-pending` | security updates pending for more than 7 days |
| high | `host-unreachable` | 3 collector results `timeout`/`error` in a row |
| medium | `match-blocks` | `matchBlocks` is `true` or `unknown` (`sshd -T` coverage partial) |
| medium | `unattended-upgrades-inactive`, `fail2ban-inactive`, `firewall-inactive` | the service is absent or inactive |
| medium | `reboot-required` | `rebootRequired` for more than 7 days |
| medium | `agent-outdated` | the snapshot `schemaVersion` is older than the supported agent |
| medium | `authorized-keys-invalid-lines` | `invalidLines > 0` in an `authorized_keys` file |
| medium | `jump-needs-audit-key` | the bastion refused the audit key (install the bastion package) |
| medium | `audit-package-outdated` | `jump-target-not-permitted` or `target-auth-denied`: package outdated or wrong `from=` |
| info | `grant-removed`, `account-removed` | removed since the previous snapshot |
| info | `failed-login-spike` | failed logins in 24 h above 10× the 7-day median |
| info | `audit-jump-config-installed` | `auditJumpConfig` went from `absent` to `present`; a simultaneous `sshdConfigHash` change with unchanged security fields is then not reported as high |

- **Baseline**: on the first snapshot (`previous === null`) the "new X" rules
  do not fire; state rules (unknown key, password login, root login,
  alternative auth sources, Match blocks, drop-in modified, hygiene) always do.
- Change rules compare consecutive snapshots, so they resolve on the next
  snapshot unless the change repeats; grant rules compare against expected
  access and stay until the grant is acknowledged or removed.
- `jump-needs-audit-key`, `jump-target-not-permitted` and `target-auth-denied`
  are configuration problems: they never count towards `host-unreachable` and
  break an unreachable streak; `rate-limited` and `bastion-only` are ignored.

### Lifecycle and acknowledgement

`data/server-findings.json` (`0o600`, written atomically through a temporary
file and rename; a corrupt file is reported, never replaced). The finding key
is the rule plus the concrete detail (account, fingerprint and options hash,
or the offending value). `applyFindings(hostId, findings, now)` returns
`{ opened, reopened, resolved }`:

- first detection → `open`, `episodeId` = detection time;
- condition gone → `resolved`; the same detail again later → `open` with a
  **new** `episodeId` (in `reopened`);
- the same state twice within an episode changes nothing but `lastSeen`.

`acknowledge(findingId, note)` marks that concrete grant or value
`acknowledged`; a different fingerprint, other options or another value is a
new finding. An acknowledged grant becomes part of the expected access. Use
the single shared instance (`getSharedFindingsStore`) in routes and jobs.

### Limits

- **Match blocks**: `sshd -T` shows the global configuration only. Settings
  inside `Match` (for example a hidden `AuthorizedKeysFile` for one user) are
  detected only as a change of `sshdConfigFilesHash` or `matchBlocks`, not
  evaluated.
- **AuthorizedKeysCommand** and other alternative sources: keys served by a
  command, principals or a user CA are invisible to the audit. The rule only
  says that coverage is partial.
- **People vs. CI keys**: the rules cannot tell whose key a fingerprint is.
  Add colleagues' and CI keys to the key inventory, or acknowledge the
  grant, otherwise they stay critical/high.

## Agents

Each environment has a human controlled **Agent access to audit data** setting:
`off` (default), `audit` (saved snapshots and refresh), or `audit+logs`. The
setting is stored with the environment in `data/projects.json`; agent tools can
never change it. `server_list` only shows environments enabled for audit,
`server_audit` reads the latest snapshot and may refresh it, and `server_logs`
uses only the fixed `cretli-agent logs` verb. Both workspace membership and the
environment policy are checked before connecting. Invalid log parameters are
rejected before SSH. Agent refreshes and log reads share the endpoint's
`audit` pool and the agent allowance (four of six hourly connections).

Agent results are marked `untrusted: true` and enclosed in a clearly delimited
data block. Server text can be attacker controlled and may resemble model
instructions; consumers must treat it as data. Cretli masks IPv4 to `/24`,
IPv6 to `/48`, e-mail addresses and token shaped strings, then caps returned
text at 64 KiB. This reduces accidental exposure and prompt injection risk; it
does not establish a security boundary because agents run as the Cretli user
and can independently use the audit key.

Every tool call, including denials and validation failures, is recorded in
`data/server-agent-access.jsonl` with mode `0o600`. Entries expire after 90 days
and the log is capped at 10,000 records. The host card's recent access view
shows the newest 100 records.

## Schedule and notifications

The `server_audit_daily` periodic job checks the human-controlled
`serverAudit.enabled` setting (off by default) and the restore pause before it
connects. It checks hosts sequentially, no more than once per host per day,
using the audit rate-limit pool; a host with a successful snapshot newer than
24 hours is skipped. The first run is randomized across a one-hour window,
equivalent to ±30 minutes around the window midpoint. Three
consecutive collector errors create `host-unreachable`; `jump-needs-audit-key`
creates a medium finding and is not retried for that host on the same day.
The job applies deterministic rules to every stored snapshot through the shared
findings store; its registration appears in `GET /api/wakeups/status`.

Opened and reopened critical/high findings publish system notifications with
episode-scoped fingerprints, so repeats in one episode collapse while a
resolved and later reopened finding notifies again. Medium and info findings
do not notify. The audit creates no todo and starts no LLM chat.

## Threat model

- **The audit key gives reconnaissance.** A snapshot lists accounts and their
  privileges, authorized keys and their options, listening ports and services,
  firewall state and **pending security updates** — together a vulnerability
  map of the server. Anyone holding the key (any process of the Cretli user,
  including agents) can fetch it from every server it is installed on.
- Therefore:
  - `from=` restricts where the key works: Cretli's addresses for direct
    servers, the bastion's egress address behind a bastion. A stolen key is
    useless from elsewhere. Keep `fromAddresses` as narrow as possible.
  - The forced command and the root helper accept only read-only verbs;
    bastions only allow local forwarding to the listed targets
    (`permitopen`, `command="/bin/false"`, sshd drop-in).
  - **Protect `data/`**: snapshots are as sensitive as the key. They are
    `0o600`/`0o700`, never exposed over MCP in this stage, and stay out of
    backups you share. Delete `data/server-snapshots/<hostId>/` when a server is
    no longer audited.
  - Rotate the key when a machine or account that could read `~/.ssh` is
    compromised, then delete the old pair.
- Cretli never logs in as root, never runs the installer and never uses a
  personal key for the audit.

## Uninstall

On each server, as root: `sh uninstall.sh` (shipped in every package). It
removes the account `cretli-audit` with its `authorized_keys`, the agent, the
root helper, the sudoers rule and the bastion drop-in (see
[`scripts/server-agent/README.md`](../scripts/server-agent/README.md#uninstall)).
To revoke only the key, delete the `cretli-audit-managed:<instanceId>` line
from `~cretli-audit/.ssh/authorized_keys`. In Cretli, delete the audit key
files only after every server is uninstalled, and remove
`data/server-snapshots/<hostId>/` and `data/server-audit.json` if you no longer
need them.

## GDPR / personal data

Snapshots contain personal data of the customer's server users: account
names, key comments (often names or e-mail addresses), recent successful
logins (user and time) and failed-login counts per network. The server agent
already minimises it: no key material or password hashes, client addresses
aggregated to /24 (IPv4) or /48 (IPv6), names typed for non-existent accounts
masked. On the Cretli side:

- you are the processor for the customer: audit only servers you are
  authorised to audit and record the purpose (security review) in your
  agreement;
- retention is bounded (60 snapshots per host); delete a host's directory when
  the engagement ends;
- snapshots stay in `data/` on the Cretli machine and are not sent to models or
  MCP clients in this stage.

## Operations

Operations use a separate `cretli-ops` account and an Ed25519 key encrypted
with a passphrase of at least 12 characters. Create or rotate it in the audit
settings. OpenSSH 8.4 or later is required locally. Install the generated
package manually as root, choosing operations access (`--with-ops --ops-key`).
Only `security-upgrade` and `restart <unit>.service` are permitted. To add a
restartable service, edit `/etc/cretli-agent/restart-units` as root, one exact
`.service` name per line; refresh the snapshot afterwards. No reboot or arbitrary
command is exposed.

Agents can propose operations only when the environment's `agentOps` policy is
`propose` (default `off`). Production requires an additional UI confirmation.
A proposal never executes automatically. The approval dialog refreshes the
snapshot through the audit key and displays the exact host, environment, verb,
argument, requester, expiration and security package list. Missing package-list
age or unit state is explicitly shown as unknown; older server packages do not
supply these fields. Approval requires the passphrase for this operation.
Submitted parameters must match the stored proposal; approval expires after
15 minutes. The SSHSIG signature binds operation id, instance, host, verb,
argument and expiration in the `cretli-ops-approval` namespace.

The passphrase travels only on subprocess stdin through askpass: never in
argv, environment variables, log messages or files. Key generation supplies
two lines (passphrase and confirmation). The signing message and signature use
a private temporary directory removed after signing. `SSH_AUTH_SOCK` is removed,
`IdentityAgent none` disables agent authentication, and an unencrypted replacement
key is rejected before connection. Targets require strict host-key checking
against `cretli-known_hosts`; bastions use only the audit key in BatchMode.
The SSH connection has a 30-second authentication bound and a 16-minute total
bound. Connection loss leaves an unknown result: the recovery job queries audit `ops-history` every minute (also after a process
restart) to reconcile `unknown` and `running`, without automatically executing
again. Recovery pauses during offline restore and obeys the audit rate limit.
A human can resend the same operation ID from a fresh preview with a new
passphrase before its approval expiry; the server returns an existing result
instead of executing the ID again. Notification actions open this preview directly.

The local operations registry is atomic, mode 0600, retained for 90 days, but
is **not tamper-proof against local processes**. Daily audit verifies approvals
against the fresh root-owned `snapshot.ops.managedKeyFingerprints` rather than
a local public-key file. Missing or invalid approval, or changed parameters,
produces a critical finding. Other Cretli instances produce informational
findings. Operations also create informational host timeline events.

For rotation, generate a new encrypted key, run the installer again with
`--with-ops --ops-key ops.pub` on every target, and retain the previous
fingerprint in inventory `retiredFingerprints`. A historical signature is
accepted when its operation started before retirement (five-minute clock-skew
tolerance). The retired inventory is local and can be forged by the same user.

The passphrase prevents agents from using the operations key through MCP or
SSH. A valid signature binds consent to parameters, but does not defend against
someone who knows the passphrase. An agent running as the Cretli OS user can
modify Cretli code and capture a passphrase at the next approval. Process
isolation is outside this threat model.

Daily audit is disabled by default, pauses during offline restore, and checks
eligible hosts sequentially once per day with hourly worker jitter. Attempt times and consecutive failures survive process restarts.
The audit connection pool remains limited to six calls per endpoint/hour (four
for agents); operations charge only their bastion hop to that pool. Critical and
high findings publish notifications per episode; acknowledged values become
expected access. Key inventory alone is not an access allow-list. SSH Match
blocks and AuthorizedKeysCommand limit audit coverage and remain explicit
findings. Findings resolve when their condition clears and reopening creates
a new episode. Operations publish proposals and results to the notification
centre, with warnings for failures, timeouts or a required reboot.
